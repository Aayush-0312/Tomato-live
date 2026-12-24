# Tomato Live Backend — Walkthrough & Design Explanation

This document explains how every piece of the backend fits together so you can walk judges or interviewers through the architecture confidently.

## 1. Request & Event Lifecycle
```text
Customer creates order (POST /api/orders)
  -> status: PENDING_PAYMENT
Payment provider calls POST /api/payments/webhook (raw body + HMAC-SHA256)
  -> verifies signature using crypto.timingSafeEqual
  -> inserts event_id into payment_events (ON CONFLICT DO NOTHING = idempotent)
  -> updates order status -> PAID, sets dispatch_deadline_at (+120s)
  -> enqueues BullMQ job `dispatch-order` (deterministic jobId)
BullMQ dispatch worker runs:
  -> queries Redis GEOSEARCH riders:geo within 5km sorted by distance
  -> filters by Redis presence TTL key (rider:presence:<id>, 60s)
  -> confirms availability in Postgres (is_available = TRUE, active_order_id IS NULL)
  -> inserts dispatch_offers row (status: OFFERED, expires in 30s)
  -> schedules delayed BullMQ job `offer-timeout` (30s)
  -> publishes SSE event `dispatch_offer_sent` via Redis Pub/Sub
Rider accepts (POST /api/riders/offers/:offerId/accept):
  -> Postgres transaction locks: order row -> offer row -> rider row (FOR UPDATE)
  -> exactly ONE winner transitions order -> ASSIGNED, marks other offers SUPERSEDED
  -> marks rider unavailable (active_order_id = orderId)
  -> publishes SSE event `order_assigned`
Rider pings location every 5s (POST /api/riders/location):
  -> updates Redis GEO + 60s TTL + live location JSON
  -> publishes SSE event `rider_location` to order channel
Customer receives live updates over ONE shared Redis Pub/Sub subscriber
  -> fanned out via Map<orderId, Set<res>> on GET /api/orders/:orderId/stream
```

## 2. Why Each Concurrency Safeguard Exists
- **Duplicate payment webhooks:** `payment_events.event_id` has a `UNIQUE` constraint and uses `ON CONFLICT (event_id) DO NOTHING`. Replaying the same webhook returns `200 { duplicate: true }` and never creates a second dispatch job.
- **Two riders accepting the same order simultaneously (G1):** Inside a single transaction we execute `SELECT * FROM orders WHERE id = $1 FOR UPDATE` first. PostgreSQL serializes both requests: the winner assigns the order and receives `200 OK`; the loser sees `order.rider_id !== null` and receives `409 ORDER_ALREADY_ASSIGNED`.
- **One rider accepting two orders simultaneously (G1):** Because the transaction also locks `SELECT * FROM riders WHERE id = $1 FOR UPDATE` and verifies `active_order_id IS NULL`, a rider can only hold one active order at a time.
- **Deadlock prevention:** Every transaction locks rows in the exact same order (`orders` -> `dispatch_offers` -> `riders`).
- **Stale rider cleanup:** Redis GEO entries do not support per-member TTLs natively, so every rider ping writes a companion key `rider:presence:<riderId>` with `EX 60`. The worker ignores any rider whose presence key has expired.

## 3. Why Raw Body Matters for Payment Webhooks
`express.json()` parses and re-serializes JSON, which can alter whitespace or key ordering and break HMAC verification. Mounting:
```js
app.use('/api/payments', express.raw({ type: 'application/json' }), paymentsRoutes);
```
**before** `app.use(express.json())` preserves the exact bytes sent by the payment gateway so HMAC-SHA256 matches reliably.

## 4. BullMQ & Redis Connection Separation
BullMQ uses blocking commands (`BRPOPLPUSH`/streams) and requires `maxRetriesPerRequest: null`. Redis Pub/Sub puts a subscribed connection into subscriber-only mode. That is why `src/redis/client.js` keeps separate connections:
1. `redis` — normal commands (`GEOADD`, `GEOSEARCH`, `SET/EX`, `GET`, `PUBLISH`).
2. `bullConnection` & `bullWorkerConnection` — BullMQ queue and worker (`maxRetriesPerRequest: null`).
3. `subscriber` — single shared Pub/Sub subscriber fanned out to all SSE clients.

## 5. Grounded AI Support (M7)
`POST /api/support/ask` never lets the LLM hallucinate order state:
1. A deterministic classifier (`classifyOrderDelay`) analyzes live PostgreSQL status, offer rejection/expiry counts, order age, and ETA.
2. If `GEMINI_API_KEY` is configured, it invokes `gemini-3.5-flash-lite` via `@google/genai` with a tool declaration (`getOrderStatusSnapshot`) and strictly grounded context.
3. If the key is unset or the API call fails, it returns the grounded deterministic answer with `source: "deterministic_fallback"`.
