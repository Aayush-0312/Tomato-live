import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../middleware/error.js';
import { publishOrderEvent } from '../../realtime/tracking.pubsub.js';
import { mapOrderRow, recordStatusHistory } from '../orders/orders.service.js';

const router = Router();

const MAX_TIMESTAMP_SKEW_SEC = 300;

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

// Verifies X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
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

// POST /api/payments/webhook — MUST be mounted with express.raw({ type: 'application/json' }) BEFORE express.json()
router.post('/webhook', async (req, res) => {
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

  // Unknown event types: verify, record idempotently if needed, and return 200
  if (eventType !== 'payment.succeeded') {
    const inserted = await withTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_valid, raw_payload)
         VALUES ($1, NULL, $2, $3, TRUE, $4::jsonb)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, eventType, data?.amount ?? null, JSON.stringify(jsonPayload)]
      );
      return ins.rowCount > 0;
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

  const outcome = await withTransaction(async (client) => {
    const orderRes = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for webhook.');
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

    // Reject amount mismatch safely
    if (Math.abs(Number(amount) - Number(order.total)) >= 0.01) {
      throw new AppError(
        400,
        'AMOUNT_MISMATCH',
        `Payment amount (${Number(amount)}) does not match order total (${Number(order.total)}).`
      );
    }

    // Idempotent insert into payment_events (PK event_id)
    const eventInsert = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_valid, raw_payload)
       VALUES ($1, $2, $3, $4, TRUE, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, orderId, eventType, Number(amount), JSON.stringify(jsonPayload)]
    );

    if (eventInsert.rowCount === 0) {
      return { duplicate: true, order: mapOrderRow(order), transitioned: false };
    }

    // Transition PLACED -> ACCEPTED atomically ONLY on payment.succeeded
    let updatedOrder = order;
    let transitioned = false;
    if (order.status === 'PLACED') {
      const updRes = await client.query(
        `UPDATE orders
         SET status = 'ACCEPTED',
             payment_status = 'PAID',
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId]
      );
      updatedOrder = updRes.rows[0];
      transitioned = true;

      await recordStatusHistory(client, {
        orderId,
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        actorRole: 'payment_webhook',
        reason: `Payment succeeded (${eventId})`,
        metadata: { event_id: eventId, amount: Number(amount) },
      });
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

  return res.status(200).json({
    received: true,
    duplicate: outcome.duplicate,
  });
});

export default router;
