import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../middleware/error.js';
import { publishOrderEvent } from '../../realtime/tracking.pubsub.js';
import { mapOrderRow, recordStatusHistory } from '../orders/orders.service.js';

let cachedRazorpayClient = null;
let cachedKeyId = '';
let cachedKeySecret = '';

export function isRazorpayConfigured() {
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

export function requireRazorpayConfigured() {
  if (!isRazorpayConfigured()) {
    throw new AppError(
      503,
      'RAZORPAY_NOT_CONFIGURED',
      'Razorpay Test Mode keys are not configured on the server.'
    );
  }
}

export function requireRazorpayWebhookConfigured() {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    throw new AppError(
      503,
      'RAZORPAY_NOT_CONFIGURED',
      'Razorpay webhook secret is not configured on the server.'
    );
  }
}

export function getRazorpayClient() {
  requireRazorpayConfigured();
  // Recreate client only if credentials changed at runtime
  if (
    !cachedRazorpayClient ||
    cachedKeyId !== env.RAZORPAY_KEY_ID ||
    cachedKeySecret !== env.RAZORPAY_KEY_SECRET
  ) {
    cachedRazorpayClient = new Razorpay({
      key_id: env.RAZORPAY_KEY_ID,
      key_secret: env.RAZORPAY_KEY_SECRET,
    });
    cachedKeyId = env.RAZORPAY_KEY_ID;
    cachedKeySecret = env.RAZORPAY_KEY_SECRET;
  }
  return cachedRazorpayClient;
}

// Constant-time hex signature comparison helper
function safeHexEqual(expectedHex, providedHex) {
  if (!providedHex || typeof providedHex !== 'string' || !/^[a-fA-F0-9]{64}$/.test(providedHex)) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// Verifies Razorpay Checkout signature: HMAC-SHA256(secret, "<razorpay_order_id>|<razorpay_payment_id>")
export function verifyRazorpayPaymentSignature({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  secret = env.RAZORPAY_KEY_SECRET,
}) {
  if (!secret || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return false;
  }
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  return safeHexEqual(expectedHex, razorpaySignature);
}

// Verifies Razorpay Webhook header X-Razorpay-Signature: HMAC-SHA256(webhookSecret, rawBody)
export function verifyRazorpayWebhookSignature(
  rawBodyBuffer,
  signatureHeader,
  secret = env.RAZORPAY_WEBHOOK_SECRET
) {
  if (!secret || !Buffer.isBuffer(rawBodyBuffer) || !signatureHeader) {
    return false;
  }
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBodyBuffer)
    .digest('hex');
  return safeHexEqual(expectedHex, signatureHeader);
}

// Records non-order or unmatched payment events idempotently
export async function recordStandalonePaymentEvent({
  eventId,
  eventType,
  amount = null,
  rawPayload,
}) {
  return withTransaction(async (client) => {
    const ins = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_valid, raw_payload)
       VALUES ($1, NULL, $2, $3, TRUE, $4::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, eventType, amount, JSON.stringify(rawPayload)]
    );
    return ins.rowCount > 0;
  });
}

// Shared atomic PLACED -> ACCEPTED payment transition used by legacy webhook, Razorpay verify, and Razorpay webhook
export async function settleOrderPayment({
  orderId,
  eventId,
  eventType,
  amount,
  rawPayload,
  actorRole,
  reason,
  razorpayOrderId = null,
  razorpayPaymentId = null,
  actorId = null,
}) {
  const outcome = await withTransaction(async (client) => {
    // Lock order row before checking replay/status so concurrent webhook + verify serialize cleanly
    const orderRes = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for payment.');
    }

    const order = orderRes.rows[0];

    // Check replay FIRST so valid replays return duplicate: true without mutating state
    const existingEvent = await client.query(
      'SELECT event_id FROM payment_events WHERE event_id = $1',
      [eventId]
    );
    if (existingEvent.rows.length > 0) {
      return { duplicate: true, order: mapOrderRow(order), transitioned: false };
    }

    // Reject amount mismatch safely when amount is supplied
    if (amount !== null && amount !== undefined) {
      const numericAmount = Number(amount);
      if (Number.isNaN(numericAmount) || Math.abs(numericAmount - Number(order.total)) >= 0.01) {
        throw new AppError(
          400,
          'AMOUNT_MISMATCH',
          `Payment amount (${numericAmount}) does not match order total (${Number(order.total)}).`
        );
      }
    }

    // Idempotent insert into payment_events (PK event_id)
    const eventInsert = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_valid, raw_payload)
       VALUES ($1, $2, $3, $4, TRUE, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [
        eventId,
        orderId,
        eventType,
        amount !== null && amount !== undefined ? Number(amount) : Number(order.total),
        JSON.stringify(rawPayload),
      ]
    );

    if (eventInsert.rowCount === 0) {
      return { duplicate: true, order: mapOrderRow(order), transitioned: false };
    }

    let updatedOrder = order;
    let transitioned = false;

    if (order.status === 'PLACED') {
      const updRes = await client.query(
        `UPDATE orders
         SET status = 'ACCEPTED',
             payment_status = 'PAID',
             razorpay_order_id = COALESCE($2, razorpay_order_id),
             razorpay_payment_id = COALESCE($3, razorpay_payment_id),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, razorpayOrderId, razorpayPaymentId]
      );
      updatedOrder = updRes.rows[0];
      transitioned = true;

      await recordStatusHistory(client, {
        orderId,
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        actorId,
        actorRole,
        reason,
        metadata: {
          event_id: eventId,
          amount: amount !== null && amount !== undefined ? Number(amount) : Number(order.total),
          ...(razorpayOrderId ? { razorpay_order_id: razorpayOrderId } : {}),
          ...(razorpayPaymentId ? { razorpay_payment_id: razorpayPaymentId } : {}),
        },
      });
    } else if (razorpayPaymentId && !order.razorpay_payment_id) {
      // Backfill Razorpay payment id if verify/webhook arrives second
      const updRes = await client.query(
        `UPDATE orders
         SET razorpay_payment_id = COALESCE($2, razorpay_payment_id),
             razorpay_order_id = COALESCE($3, razorpay_order_id),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, razorpayPaymentId, razorpayOrderId]
      );
      updatedOrder = updRes.rows[0];
    }

    return {
      duplicate: false,
      order: mapOrderRow(updatedOrder),
      transitioned,
    };
  });

  if (outcome.transitioned) {
    await publishOrderEvent(orderId, 'status_update', {
      from_status: 'PLACED',
      status: 'ACCEPTED',
      payment_status: 'PAID',
    }).catch(() => {});
  }

  return outcome;
}
