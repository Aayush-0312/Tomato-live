// G2 Load Simulation: 100 moving riders + 200-300 orders over ~120s
// Uses the exact Tomato Live evaluation contracts:
//   - POST /api/eval/actors (no secret header)
//   - POST /api/orders with Idempotency-Key
//   - POST /api/payments/webhook with X-Signature: t=<unix>,v1=<hex>
//   - POST /api/orders/:id/status (ACCEPTED -> READY -> PICKED_UP -> DELIVERED)
//   - POST /api/riders/:id/location (pure Redis hot path)
//   - GET /api/riders/:id/offers ({ offers: [{ offer_id, order_id }] })
//   - POST /api/riders/:id/offers/:offerId/accept
// Verifies 0 double assignments & 0 capacity overflows directly in PostgreSQL.

import 'dotenv/config';
import crypto from 'node:crypto';
import pg from 'pg';

const BASE_URL = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const RIDER_COUNT = Number(process.env.RIDERS || 100);
const ORDER_COUNT = Number(process.env.ORDERS || 220);
const DURATION_SEC = Number(process.env.DURATION_SEC || 120);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_live';

const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildWebhookHeaders(rawBody) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Signature': `t=${t},v1=${v1}`,
  };
}

async function request(path, { method = 'GET', token, body, headers = {} } = {}) {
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

  const start = performance.now();
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  const latencyMs = performance.now() - start;
  const json = await res.json().catch(() => null);
  return { status: res.status, json, latencyMs };
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(1));
}

async function runSimulation() {
  console.log(
    `Starting Tomato Live G2 simulation: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders over ${DURATION_SEC}s -> ${BASE_URL}`
  );

  const health = await request('/health');
  if (health.status !== 200) {
    throw new Error(`Server not healthy (${health.status}): ${JSON.stringify(health.json)}`);
  }

  // Seed actors via POST /api/eval/actors (NO secret or JWT header)
  const seed = await request('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: 10,
      customers: 30,
      near: { lat: BASE_LAT, lng: BASE_LNG },
      rider_capacity: 2,
    },
  });
  if (seed.status !== 201) {
    throw new Error(`POST /api/eval/actors failed (${seed.status}): ${JSON.stringify(seed.json)}`);
  }

  const { customers, restaurants, riders } = seed.json;
  const riderState = riders.map((r) => ({
    ...r,
    lat: BASE_LAT + (Math.random() - 0.5) * 0.03,
    lng: BASE_LNG + (Math.random() - 0.5) * 0.03,
    dLat: (Math.random() - 0.5) * 0.001,
    dLng: (Math.random() - 0.5) * 0.001,
  }));

  const stats = {
    pingsSent: 0,
    pingErrors: 0,
    rateLimited429: 0,
    ordersCreated: 0,
    ordersPaid: 0,
    ordersReady: 0,
    offersAccepted: 0,
    ordersDelivered: 0,
    createLatencies: [],
    pingLatencies: [],
  };

  let running = true;
  const endTime = Date.now() + DURATION_SEC * 1000;

  async function riderWorker(rider, index) {
    await sleep((index % 25) * 150);
    while (running) {
      rider.lat += rider.dLat;
      rider.lng += rider.dLng;
      const ping = await request(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat: rider.lat, lng: rider.lng },
      });
      stats.pingsSent++;
      stats.pingLatencies.push(ping.latencyMs);
      if (ping.status === 429) stats.rateLimited429++;
      if (ping.status !== 200) stats.pingErrors++;

      const offers = await request(`/api/riders/${rider.id}/offers`, { token: rider.token });
      if (offers.status === 429) stats.rateLimited429++;
      const activeOffer = offers.json?.offers?.[0];
      if (activeOffer) {
        const accepted = await request(
          `/api/riders/${rider.id}/offers/${activeOffer.offer_id}/accept`,
          { method: 'POST', token: rider.token }
        );
        if (accepted.status === 200) {
          stats.offersAccepted++;
          const orderId = activeOffer.order_id;
          // Progress pickup & delivery asynchronously so rider frees capacity smoothly
          (async () => {
            await sleep(800);
            await request(`/api/orders/${orderId}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'PICKED_UP' },
            });
            await sleep(800);
            const del = await request(`/api/orders/${orderId}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'DELIVERED' },
            });
            if (del.status === 200) stats.ordersDelivered++;
          })().catch(() => {});
        }
      }

      await sleep(5000);
    }
  }

  async function orderSpawner() {
    const spreadMs = Math.max(1000, DURATION_SEC * 1000 * 0.75);
    const intervalMs = Math.floor(spreadMs / Math.max(1, ORDER_COUNT));

    for (let i = 0; i < ORDER_COUNT && Date.now() < endTime; i++) {
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];

      const orderRes = await request('/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': `sim-${crypto.randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          dropoff: {
            lat: BASE_LAT + (Math.random() - 0.5) * 0.02,
            lng: BASE_LNG + (Math.random() - 0.5) * 0.02,
          },
          items: [{ name: 'Combo Meal', qty: 1, price: 299.0 }],
        },
      });
      if (orderRes.status === 429) stats.rateLimited429++;

      if (orderRes.status === 201) {
        stats.ordersCreated++;
        stats.createLatencies.push(orderRes.latencyMs);
        const order = orderRes.json;

        const webhookBody = JSON.stringify({
          id: `sim-evt-${order.id}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: order.total },
        });
        const hook = await request('/api/payments/webhook', {
          method: 'POST',
          headers: buildWebhookHeaders(webhookBody),
          body: webhookBody,
        });
        if (hook.status === 200) {
          stats.ordersPaid++;
          const ready = await request(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: restaurant.token,
            body: { status: 'READY' },
          });
          if (ready.status === 200) stats.ordersReady++;
        }
      }

      await sleep(intervalMs);
    }
  }

  const riderPromises = riderState.map((r, idx) => riderWorker(r, idx));
  await orderSpawner();

  const remaining = endTime - Date.now();
  if (remaining > 0) await sleep(remaining);
  running = false;
  await Promise.allSettled(riderPromises);

  // Verify DB invariants: 0 double assignments & 0 capacity overflows
  const db = new pg.Pool({ connectionString: DATABASE_URL });
  let doubleAssignments = 0;
  let capacityOverflows = 0;
  try {
    const dupRes = await db.query(
      `SELECT COUNT(*)::int AS count FROM (
         SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
       ) t`
    );
    doubleAssignments = dupRes.rows[0].count;

    const capRes = await db.query(
      `SELECT COUNT(*)::int AS count FROM riders WHERE active_orders < 0 OR active_orders > capacity`
    );
    capacityOverflows = capRes.rows[0].count;
  } finally {
    await db.end();
  }

  console.log('\n=== Tomato Live G2 Simulation Summary ===');
  console.log({
    riders: RIDER_COUNT,
    targetOrders: ORDER_COUNT,
    ordersCreated: stats.ordersCreated,
    ordersPaid: stats.ordersPaid,
    ordersReady: stats.ordersReady,
    offersAccepted: stats.offersAccepted,
    ordersDelivered: stats.ordersDelivered,
    pingsSent: stats.pingsSent,
    pingErrors: stats.pingErrors,
    rateLimited429: stats.rateLimited429,
    doubleAssignments,
    capacityOverflows,
    orderCreateLatencyMs: {
      p50: percentile(stats.createLatencies, 50),
      p95: percentile(stats.createLatencies, 95),
    },
    locationPingLatencyMs: {
      p50: percentile(stats.pingLatencies, 50),
      p95: percentile(stats.pingLatencies, 95),
    },
  });

  if (doubleAssignments > 0 || capacityOverflows > 0 || stats.rateLimited429 > 0) {
    process.exit(1);
  }
}

runSimulation().catch((err) => {
  console.error('Simulation failed:', err.message);
  process.exit(1);
});
