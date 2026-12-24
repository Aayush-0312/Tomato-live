import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { AppError } from '../../middleware/error.js';
import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { getOrderById } from '../orders/orders.service.js';
import {
  getRazorpayClient,
  requireRazorpayConfigured,
  requireRazorpayWebhookConfigured,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  recordStandalonePaymentEvent,
  settleOrderPayment,
} from './payments.service.js';

const router = Router();

const MAX_TIMESTAMP_SKEW_SEC = 300;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const webhookPayloadSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(120),
  data: z
    .object({
      order_id: z.string().uuid().optional(),
      amount: z.coerce.number().optional(),
    })
    .passthrough()
    .optional(),
});

const razorpayOrderSchema = z.object({
  order_id: z.string().uuid(),
});

const razorpayVerifySchema = z.object({
  order_id: z.string().uuid(),
  razorpay_order_id: z.string().min(1).max(120),
  razorpay_payment_id: z.string().min(1).max(120),
  razorpay_signature: z.string().min(1).max(256),
});

// Verifies legacy hackathon X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
function verifyTimestampedSignature(rawBodyBuffer, signatureHeader) {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { valid: false, reason: 'Missing X-Signature header.' };
  }

  const parts = {};
  for (const segment of signatureHeader.split(',')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx === -1) continue;
    const key = segment.slice(0, eqIdx).trim();
    const value = segment.slice(eqIdx + 1).trim();
    parts[key] = value;
  }

  const timestampStr = parts.t;
  const sigHex = parts.v1;

  if (!timestampStr || !/^\d+$/.test(timestampStr) || !sigHex || !/^[a-fA-F0-9]{64}$/.test(sigHex)) {
    return { valid: false, reason: 'Malformed X-Signature header format.' };
  }

  const timestampSec = Number(timestampStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > MAX_TIMESTAMP_SKEW_SEC) {
    return { valid: false, reason: 'Webhook signature timestamp is stale.' };
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestampStr}.`, 'utf8'),
    rawBodyBuffer,
  ]);
  const expectedHex = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(signedPayload)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(sigHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, reason: 'Signature length mismatch.' };
  }

  const match = crypto.timingSafeEqual(expectedBuf, providedBuf);
  return match
    ? { valid: true }
    : { valid: false, reason: 'HMAC-SHA256 signature mismatch.' };
}

function assertOwningCustomer(user, order) {
  if (user.role !== 'customer' || order.customer_id !== user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the owning customer can pay for this order.');
  }
}

// POST /api/payments/webhook — MUST be mounted with express.raw({ type: 'application/json' }) BEFORE express.json()
export async function handleLegacyPaymentWebhook(req, res) {
  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody)) {
    throw new AppError(
      400,
      'INVALID_RAW_BODY',
      'Webhook endpoint requires raw JSON body.'
    );
  }

  const sigCheck = verifyTimestampedSignature(rawBody, req.headers['x-signature']);
  if (!sigCheck.valid) {
    throw new AppError(401, 'INVALID_SIGNATURE', sigCheck.reason);
  }

  let jsonPayload;
  try {
    jsonPayload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook payload is not valid JSON.');
  }

  const parsed = webhookPayloadSchema.safeParse(jsonPayload);
  if (!parsed.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Webhook payload validation failed.',
      parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    );
  }

  const { id: eventId, type: eventType, data } = parsed.data;

  // Unknown event types: verify, record idempotently, and return 200
  if (eventType !== 'payment.succeeded') {
    const inserted = await recordStandalonePaymentEvent({
      eventId,
      eventType,
      amount: data?.amount ?? null,
      rawPayload: jsonPayload,
    });
    return res.status(200).json({ received: true, duplicate: !inserted });
  }

  const orderId = data?.order_id;
  const amount = data?.amount;

  if (!orderId || amount === undefined || Number.isNaN(Number(amount))) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'payment.succeeded webhook requires data.order_id and numeric data.amount.'
    );
  }

  const outcome = await settleOrderPayment({
    orderId,
    eventId,
    eventType,
    amount: Number(amount),
    rawPayload: jsonPayload,
    actorRole: 'payment_webhook',
    reason: `Payment succeeded (${eventId})`,
  });

  return res.status(200).json({
    received: true,
    duplicate: outcome.duplicate,
  });
}

// POST /api/payments/razorpay/webhook — MUST be mounted with express.raw({ type: 'application/json' }) BEFORE express.json()
export async function handleRazorpayWebhook(req, res) {
  requireRazorpayWebhookConfigured();

  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody)) {
    throw new AppError(
      400,
      'INVALID_RAW_BODY',
      'Razorpay webhook endpoint requires raw JSON body.'
    );
  }

  const signature = req.headers['x-razorpay-signature'];
  if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid X-Razorpay-Signature header.');
  }

  let jsonPayload;
  try {
    jsonPayload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Razorpay webhook payload is not valid JSON.');
  }

  const eventType = typeof jsonPayload?.event === 'string' ? jsonPayload.event : 'unknown';
  const headerEventId = req.headers['x-razorpay-event-id'];
  const eventId =
    typeof headerEventId === 'string' && headerEventId.trim()
      ? `razorpay:evt:${headerEventId.trim()}`
      : `razorpay:body:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;

  if (eventType !== 'payment.captured' && eventType !== 'order.paid') {
    const inserted = await recordStandalonePaymentEvent({
      eventId,
      eventType,
      rawPayload: jsonPayload,
    });
    return res.status(200).json({ received: true, duplicate: !inserted });
  }

  const paymentEntity = jsonPayload?.payload?.payment?.entity || null;
  const orderEntity = jsonPayload?.payload?.order?.entity || null;

  const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id || null;
  const razorpayPaymentId = paymentEntity?.id || null;
  const amountPaise =
    paymentEntity?.amount ?? orderEntity?.amount_paid ?? orderEntity?.amount ?? null;
  const amountInr =
    amountPaise !== null && !Number.isNaN(Number(amountPaise))
      ? Number(amountPaise) / 100
      : null;

  const candidateOrderId =
    paymentEntity?.notes?.order_id ||
    orderEntity?.notes?.order_id ||
    orderEntity?.receipt ||
    null;

  // Match by stored razorpay_order_id first, then fall back to internal order UUID in notes/receipt
  let orderId = null;
  if (razorpayOrderId) {
    const byRzp = await pool.query(
      'SELECT id FROM orders WHERE razorpay_order_id = $1 LIMIT 1',
      [razorpayOrderId]
    );
    if (byRzp.rows.length > 0) {
      orderId = byRzp.rows[0].id;
    }
  }
  if (!orderId && typeof candidateOrderId === 'string' && UUID_REGEX.test(candidateOrderId)) {
    const byId = await pool.query('SELECT id FROM orders WHERE id = $1 LIMIT 1', [
      candidateOrderId,
    ]);
    if (byId.rows.length > 0) {
      orderId = byId.rows[0].id;
    }
  }

  if (!orderId) {
    const inserted = await recordStandalonePaymentEvent({
      eventId,
      eventType,
      amount: amountInr,
      rawPayload: jsonPayload,
    });
    return res.status(200).json({ received: true, duplicate: !inserted });
  }

  const outcome = await settleOrderPayment({
    orderId,
    eventId,
    eventType,
    amount: amountInr,
    rawPayload: jsonPayload,
    actorRole: 'razorpay_webhook',
    reason: `Razorpay ${eventType} (${razorpayPaymentId || eventId})`,
    razorpayOrderId,
    razorpayPaymentId,
  });

  return res.status(200).json({
    received: true,
    duplicate: outcome.duplicate,
  });
}

// POST /api/payments/razorpay/order — create a Razorpay Test Mode order for a PLACED Tomato Live order
router.post('/razorpay/order', requireAuth, validateBody(razorpayOrderSchema), async (req, res) => {
  requireRazorpayConfigured();

  const order = await getOrderById(req.validatedBody.order_id);
  assertOwningCustomer(req.user, order);

  if (order.status !== 'PLACED') {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Cannot start Razorpay checkout for order in status ${order.status}.`,
      { status: order.status }
    );
  }

  // Razorpay expects amount in smallest currency unit (paise for INR)
  const amount = Math.round(Number(order.total) * 100);
  if (amount < 100) {
    throw new AppError(
      400,
      'INVALID_AMOUNT',
      'Order total must be at least INR 1.00 to create a Razorpay order.'
    );
  }

  const razorpay = getRazorpayClient();
  let rzpOrder;
  try {
    rzpOrder = await razorpay.orders.create({
      amount,
      currency: 'INR',
      receipt: order.id,
      notes: {
        order_id: order.id,
      },
    });
  } catch (err) {
    console.error('[razorpay] order creation failed:', err?.error?.description || err.message);
    throw new AppError(
      502,
      'RAZORPAY_ERROR',
      err?.error?.description || 'Failed to create Razorpay order.'
    );
  }

  const updRes = await pool.query(
    `UPDATE orders
     SET razorpay_order_id = $2,
         updated_at = NOW()
     WHERE id = $1 AND status = 'PLACED'
     RETURNING id`,
    [order.id, rzpOrder.id]
  );

  if (updRes.rowCount === 0) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      'Order status changed before Razorpay checkout could be saved.'
    );
  }

  return res.status(200).json({
    order_id: order.id,
    razorpay_order_id: rzpOrder.id,
    amount,
    currency: 'INR',
    key_id: env.RAZORPAY_KEY_ID,
  });
});

// POST /api/payments/razorpay/verify — verify Checkout HMAC signature and move PLACED -> ACCEPTED idempotently
router.post('/razorpay/verify', requireAuth, validateBody(razorpayVerifySchema), async (req, res) => {
  requireRazorpayConfigured();

  const {
    order_id: orderId,
    razorpay_order_id: razorpayOrderId,
    razorpay_payment_id: razorpayPaymentId,
    razorpay_signature: razorpaySignature,
  } = req.validatedBody;

  const order = await getOrderById(orderId);
  assertOwningCustomer(req.user, order);

  if (!order.razorpay_order_id || order.razorpay_order_id !== razorpayOrderId) {
    throw new AppError(
      400,
      'RAZORPAY_ORDER_MISMATCH',
      'razorpay_order_id does not match this order.'
    );
  }

  const signatureOk = verifyRazorpayPaymentSignature({
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  });
  if (!signatureOk) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid Razorpay payment signature.');
  }

  const outcome = await settleOrderPayment({
    orderId,
    eventId: `razorpay:payment:${razorpayPaymentId}`,
    eventType: 'razorpay.payment.verified',
    amount: Number(order.total),
    rawPayload: {
      order_id: orderId,
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
    },
    actorId: req.user.id,
    actorRole: 'razorpay_checkout',
    reason: `Razorpay payment verified (${razorpayPaymentId})`,
    razorpayOrderId,
    razorpayPaymentId,
  });

  return res.status(200).json({
    received: true,
    duplicate: outcome.duplicate,
    order: outcome.order,
  });
});

export default router;
