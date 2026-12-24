import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const { env, isOriginAllowed, parseCorsOrigins } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');
const { pool, checkDatabase, closePool } = await import('../src/db/pool.js');
const { runMigrations } = await import('../src/db/migrate.js');
const { checkRedis, closeRedisConnections } = await import('../src/redis/client.js');
const { closeDispatchQueue } = await import('../src/queues/dispatch.queue.js');
const {
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} = await import('../src/modules/payments/payments.service.js');

const TEST_KEY_ID = 'rzp_test_unit_mock_key';
const TEST_KEY_SECRET = 'unit_test_razorpay_key_secret_123';
const TEST_WEBHOOK_SECRET = 'unit_test_razorpay_webhook_secret_456';

function signCheckout(razorpayOrderId, razorpayPaymentId, secret = TEST_KEY_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
}

function signWebhook(rawBody, secret = TEST_WEBHOOK_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
}

describe('CORS & Razorpay Unit Tests', () => {
  test('parseCorsOrigins and isOriginAllowed enforce exact and explicit wildcard matches', () => {
    const allowed = parseCorsOrigins('http://localhost:5173, https://*.vercel.app');
    assert.equal(isOriginAllowed(undefined, allowed), true);
    assert.equal(isOriginAllowed('http://localhost:5173', allowed), true);
    assert.equal(isOriginAllowed('https://tomato-demo.vercel.app', allowed), true);
    assert.equal(isOriginAllowed('https://evil-vercel.app', allowed), false);
    assert.equal(isOriginAllowed('https://evil.example.com', allowed), false);
    assert.equal(isOriginAllowed('http://tomato-demo.vercel.app', allowed), false);

    // Without wildcard configured, *.vercel.app must NOT be allowed
    const strict = parseCorsOrigins('http://localhost:5173');
    assert.equal(isOriginAllowed('https://tomato-demo.vercel.app', strict), false);
    assert.equal(isOriginAllowed('http://localhost:5173', strict), true);
  });

  test('verifyRazorpayPaymentSignature accepts valid HMAC and rejects forged/malformed values', () => {
    const orderId = 'order_Test123456';
    const paymentId = 'pay_Test987654';
    const validSig = signCheckout(orderId, paymentId);

    assert.equal(
      verifyRazorpayPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: validSig,
        secret: TEST_KEY_SECRET,
      }),
      true
    );

    assert.equal(
      verifyRazorpayPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: signCheckout(orderId, paymentId, 'wrong_secret'),
        secret: TEST_KEY_SECRET,
      }),
      false
    );

    assert.equal(
      verifyRazorpayPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: 'pay_Tampered',
        razorpaySignature: validSig,
        secret: TEST_KEY_SECRET,
      }),
      false
    );

    assert.equal(
      verifyRazorpayPaymentSignature({
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: 'not-a-hex-signature',
        secret: TEST_KEY_SECRET,
      }),
      false
    );
  });

  test('verifyRazorpayWebhookSignature verifies exact raw bytes', () => {
    const raw = Buffer.from(JSON.stringify({ event: 'payment.captured', id: '1' }), 'utf8');
    const validSig = signWebhook(raw);

    assert.equal(verifyRazorpayWebhookSignature(raw, validSig, TEST_WEBHOOK_SECRET), true);
    assert.equal(verifyRazorpayWebhookSignature(raw, '0'.repeat(64), TEST_WEBHOOK_SECRET), false);
    assert.equal(verifyRazorpayWebhookSignature(raw, undefined, TEST_WEBHOOK_SECRET), false);
    const tampered = Buffer.from(JSON.stringify({ event: 'payment.captured', id: '2' }), 'utf8');
    assert.equal(verifyRazorpayWebhookSignature(tampered, validSig, TEST_WEBHOOK_SECRET), false);
  });
});

describe('Razorpay & Role-Scoped Order Listing Integration Tests', () => {
  let server = null;
  let baseUrl = '';
  let ready = false;

  before(async () => {
    env.enableEvalHooks = true;

    try {
      await checkDatabase();
      await checkRedis();
      await runMigrations();

      const app = createApp();
      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      ready = true;
    } catch (err) {
      console.warn(`[razorpay-tests] Skipping integration tests: ${err.message}`);
      ready = false;
    }
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeDispatchQueue();
    await closeRedisConnections();
    await closePool();
  });

  async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;

    let payload;
    if (body !== undefined) {
      if (typeof body === 'string') {
        payload = body;
      } else {
        reqHeaders['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, headers: res.headers };
  }

  async function seedActors({ riders = 0, restaurants = 1, customers = 1 } = {}) {
    const r = await api('/api/eval/actors', {
      method: 'POST',
      body: { riders, restaurants, customers, near: { lat: 12.9716, lng: 77.5946 } },
    });
    assert.equal(r.status, 201);
    return r.json;
  }

  async function placeOrder(customer, restaurant, price = 250) {
    const res = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `rzp-idem-${crypto.randomUUID()}` },
      body: {
        restaurant_id: restaurant.id,
        dropoff: { lat: 12.9816, lng: 77.6046 },
        items: [{ name: 'Biryani', qty: 1, price }],
      },
    });
    assert.equal(res.status, 201);
    return res.json;
  }

  test('Razorpay routes return 503 RAZORPAY_NOT_CONFIGURED when keys are missing', async (t) => {
    if (!ready) return t.skip('DB/Redis unavailable');

    const prevId = env.RAZORPAY_KEY_ID;
    const prevSecret = env.RAZORPAY_KEY_SECRET;
    const prevWh = env.RAZORPAY_WEBHOOK_SECRET;
    env.RAZORPAY_KEY_ID = '';
    env.RAZORPAY_KEY_SECRET = '';
    env.RAZORPAY_WEBHOOK_SECRET = '';

    try {
      const actors = await seedActors();
      const order = await placeOrder(actors.customers[0], actors.restaurants[0]);

      const createRes = await api('/api/payments/razorpay/order', {
        method: 'POST',
        token: actors.customers[0].token,
        body: { order_id: order.id },
      });
      assert.equal(createRes.status, 503);
      assert.equal(createRes.json?.error?.code, 'RAZORPAY_NOT_CONFIGURED');

      const verifyRes = await api('/api/payments/razorpay/verify', {
        method: 'POST',
        token: actors.customers[0].token,
        body: {
          order_id: order.id,
          razorpay_order_id: 'order_abc',
          razorpay_payment_id: 'pay_abc',
          razorpay_signature: 'a'.repeat(64),
        },
      });
      assert.equal(verifyRes.status, 503);
      assert.equal(verifyRes.json?.error?.code, 'RAZORPAY_NOT_CONFIGURED');

      const webhookRes = await api('/api/payments/razorpay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'payment.captured' }),
      });
      assert.equal(webhookRes.status, 503);
      assert.equal(webhookRes.json?.error?.code, 'RAZORPAY_NOT_CONFIGURED');
    } finally {
      env.RAZORPAY_KEY_ID = prevId;
      env.RAZORPAY_KEY_SECRET = prevSecret;
      env.RAZORPAY_WEBHOOK_SECRET = prevWh;
    }
  });

  test('POST /api/payments/razorpay/verify rejects forged signature (401), accepts valid HMAC, and replays cleanly', async (t) => {
    if (!ready) return t.skip('DB/Redis unavailable');

    const prevId = env.RAZORPAY_KEY_ID;
    const prevSecret = env.RAZORPAY_KEY_SECRET;
    env.RAZORPAY_KEY_ID = TEST_KEY_ID;
    env.RAZORPAY_KEY_SECRET = TEST_KEY_SECRET;

    try {
      const actors = await seedActors();
      const customer = actors.customers[0];
      const restaurant = actors.restaurants[0];
      const order = await placeOrder(customer, restaurant, 349);
      const rzpOrderId = `order_${crypto.randomBytes(6).toString('hex')}`;
      const rzpPaymentId = `pay_${crypto.randomBytes(6).toString('hex')}`;

      // Seed stored razorpay_order_id without calling live Razorpay API
      await pool.query('UPDATE orders SET razorpay_order_id = $2 WHERE id = $1', [
        order.id,
        rzpOrderId,
      ]);

      // Mismatched razorpay_order_id -> 400
      const mismatchRes = await api('/api/payments/razorpay/verify', {
        method: 'POST',
        token: customer.token,
        body: {
          order_id: order.id,
          razorpay_order_id: 'order_wrong',
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: signCheckout('order_wrong', rzpPaymentId),
        },
      });
      assert.equal(mismatchRes.status, 400);
      assert.equal(mismatchRes.json?.error?.code, 'RAZORPAY_ORDER_MISMATCH');

      // Forged signature -> 401 and order remains PLACED
      const forgedRes = await api('/api/payments/razorpay/verify', {
        method: 'POST',
        token: customer.token,
        body: {
          order_id: order.id,
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: 'f'.repeat(64),
        },
      });
      assert.equal(forgedRes.status, 401);
      assert.equal(forgedRes.json?.error?.code, 'INVALID_SIGNATURE');

      const stillPlaced = await api(`/api/orders/${order.id}`, { token: customer.token });
      assert.equal(stillPlaced.json.status, 'PLACED');

      // Valid signature -> 200 PLACED -> ACCEPTED
      const validSig = signCheckout(rzpOrderId, rzpPaymentId);
      const ok1 = await api('/api/payments/razorpay/verify', {
        method: 'POST',
        token: customer.token,
        body: {
          order_id: order.id,
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: validSig,
        },
      });
      assert.equal(ok1.status, 200);
      assert.equal(ok1.json.received, true);
      assert.equal(ok1.json.duplicate, false);
      assert.equal(ok1.json.order.status, 'ACCEPTED');
      assert.equal(ok1.json.order.payment_status, 'PAID');
      assert.equal(ok1.json.order.razorpay_payment_id, rzpPaymentId);

      // Replay -> 200 { received: true, duplicate: true }
      const ok2 = await api('/api/payments/razorpay/verify', {
        method: 'POST',
        token: customer.token,
        body: {
          order_id: order.id,
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_signature: validSig,
        },
      });
      assert.equal(ok2.status, 200);
      assert.equal(ok2.json.received, true);
      assert.equal(ok2.json.duplicate, true);
      assert.equal(ok2.json.order.status, 'ACCEPTED');
    } finally {
      env.RAZORPAY_KEY_ID = prevId;
      env.RAZORPAY_KEY_SECRET = prevSecret;
    }
  });

  test('POST /api/payments/razorpay/webhook verifies raw HMAC, settles payment.captured, and deduplicates x-razorpay-event-id', async (t) => {
    if (!ready) return t.skip('DB/Redis unavailable');

    const prevWh = env.RAZORPAY_WEBHOOK_SECRET;
    env.RAZORPAY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

    try {
      const actors = await seedActors();
      const order = await placeOrder(actors.customers[0], actors.restaurants[0], 199.5);
      const rzpOrderId = `order_${crypto.randomBytes(6).toString('hex')}`;
      const rzpPaymentId = `pay_${crypto.randomBytes(6).toString('hex')}`;
      const eventId = `evt_rzp_${crypto.randomBytes(6).toString('hex')}`;

      await pool.query('UPDATE orders SET razorpay_order_id = $2 WHERE id = $1', [
        order.id,
        rzpOrderId,
      ]);

      const rawBody = JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: rzpPaymentId,
              order_id: rzpOrderId,
              amount: 19950,
              currency: 'INR',
              notes: { order_id: order.id },
            },
          },
        },
      });

      const forgedRes = await api('/api/payments/razorpay/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Razorpay-Signature': '0'.repeat(64),
          'X-Razorpay-Event-Id': eventId,
        },
        body: rawBody,
      });
      assert.equal(forgedRes.status, 401);

      const validHeaders = {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signWebhook(Buffer.from(rawBody, 'utf8')),
        'X-Razorpay-Event-Id': eventId,
      };
      const ok1 = await api('/api/payments/razorpay/webhook', {
        method: 'POST',
        headers: validHeaders,
        body: rawBody,
      });
      assert.equal(ok1.status, 200);
      assert.deepEqual(ok1.json, { received: true, duplicate: false });

      const ok2 = await api('/api/payments/razorpay/webhook', {
        method: 'POST',
        headers: validHeaders,
        body: rawBody,
      });
      assert.equal(ok2.status, 200);
      assert.deepEqual(ok2.json, { received: true, duplicate: true });

      const fetched = await api(`/api/orders/${order.id}`, {
        token: actors.customers[0].token,
      });
      assert.equal(fetched.json.status, 'ACCEPTED');
      assert.equal(fetched.json.payment_status, 'PAID');
      assert.equal(fetched.json.razorpay_payment_id, rzpPaymentId);
    } finally {
      env.RAZORPAY_WEBHOOK_SECRET = prevWh;
    }
  });

  test('GET /api/orders scopes results strictly per role', async (t) => {
    if (!ready) return t.skip('DB/Redis unavailable');

    const actors = await seedActors({ riders: 1, restaurants: 2, customers: 2 });
    const [r1, r2] = actors.restaurants;
    const [c1, c2] = actors.customers;
    const rider = actors.riders[0];

    const o1 = await placeOrder(c1, r1, 100);
    const o2 = await placeOrder(c2, r2, 200);

    const rest1List = await api('/api/orders', { token: r1.token });
    assert.equal(rest1List.status, 200);
    assert.deepEqual(
      rest1List.json.orders.map((o) => o.id),
      [o1.id]
    );

    const rest2List = await api('/api/orders', { token: r2.token });
    assert.deepEqual(
      rest2List.json.orders.map((o) => o.id),
      [o2.id]
    );

    const cust1List = await api('/api/orders', { token: c1.token });
    assert.deepEqual(
      cust1List.json.orders.map((o) => o.id),
      [o1.id]
    );

    const riderList = await api('/api/orders', { token: rider.token });
    assert.deepEqual(riderList.json.orders, []);
  });
});
