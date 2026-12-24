# Tomato Live — Order Dispatch & Live Tracking Backend

A complete, `$0`-friendly real-time food delivery backend built with **Node.js 22+ (ESM)**, **Express 5**, **PostgreSQL (`pg`)**, **Redis (`ioredis`)**, **BullMQ v6**, **Server-Sent Events (SSE)**, and **Google Gemini (`@google/genai`, `gemini-3.5-flash-lite`)**.

## Exact Contracts Implemented
- **Consistent Error Envelope** on every endpoint:
  `{ "error": { "code": "ERROR_CODE", "message": "Human readable message", "details": null } }`
- **`POST /api/eval/actors`** — gated **only** by `ENABLE_EVAL_HOOKS=true` (returns `404` when false/unset; no secret header or JWT required). Seeds Postgres + Redis GEO + `rider:alive:<id>` TTL 60s.
- **`POST /api/orders`** (role `customer`) — requires `Idempotency-Key` header (`400` if missing), handles concurrent duplicate races via UNIQUE constraint + `23505`, computes `total` (`NUMERIC(12,2)`) server-side, starts `PLACED`.
- **`POST /api/payments/webhook`** — mounted with `express.raw({ type: 'application/json' })` BEFORE `express.json()`. Verifies `X-Signature: t=<unix>,v1=<hex>` timestamp freshness (`<= 300s`) and HMAC-SHA256 (`crypto.timingSafeEqual`). Validates `|amount - order.total| < 0.01`, logs `event_id` PK in `payment_events`, returns `200 { received: true, duplicate: true }` on replay, transitions `PLACED -> ACCEPTED` atomically only on `payment.succeeded`. Default secret: `whsec_aiopen_r2_test`.
- **`POST /api/orders/:id/status`** — `PLACED -> ACCEPTED` blocked via HTTP (`409 ILLEGAL_TRANSITION`). `ACCEPTED -> READY` commits DB + `ready_at` and enqueues async BullMQ dispatch. `PICKED_UP -> DELIVERED` and `CANCELLED` release rider `active_orders` atomically (`order -> rider` lock order).
- **`POST /api/riders/:id/location`** — pure Redis pipeline (`GEOADD riders:geo`, `SET rider:alive:<id> 1 EX 60`, `HSET rider:loc:<id>`), no Postgres on hot path, computes ETA (`Haversine * 1.3 / 25 km/h`, min 1 min), publishes `location_update` to `order:<orderId>:events`. Periodic sweep removes silent (>60s) riders from `riders:geo`.
- **`GET /api/riders/:id/offers`** — returns `{ offers: [{ offer_id, order_id, ... }] }` for active non-expired `PENDING` offers.
- **`POST /api/riders/:id/offers/:offerId/accept`** — single transaction with `order -> offer -> rider` `FOR UPDATE` locking, verifies Redis heartbeat + `order.status === 'READY'` + `active_orders < capacity` (`409 RIDER_AT_CAPACITY`), atomically assigns and expires sibling offers.
- **`GET /api/orders/:id/track`** — SSE stream supporting `Authorization: Bearer <token>` and `?token=<jwt>`, `X-Accel-Buffering: no`, single shared Redis subscriber (`order:*:events`), 20s heartbeats, disconnect cleanup.
- **`POST /api/support/ask`** — owning customer or admin only. Real multi-turn `@google/genai` (`gemini-3.5-flash-lite`) tool-calling loop invoking `get_order_snapshot`, `get_order_timeline`, `get_live_tracking`, and `classify_delay_reason`. Falls back safely to the same real DB tools with `ai_fallback: true`.

## Quick Start (Docker Compose)
```bash
cp .env.example .env
docker compose up -d --build
```
- Health: `http://localhost:3000/health`
- Swagger UI: `http://localhost:3000/docs`
- OpenAPI JSON: `http://localhost:3000/openapi.json`

## Tests & G2 Load Simulation
```bash
# Full unit + integration + race-condition test suite
npm test

# G2 load simulation (100 moving riders, 220 orders over ~120s)
npm run simulate
```

## Free-Tier Deployment (Render + Neon + Redis)
1. Provision **Neon Free Postgres** (`?sslmode=require` enables SSL automatically) and **Redis / Render Key Value**.
2. Deploy via `render.yaml` (`PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`).
3. Add `GEMINI_API_KEY` optionally for live Gemini tool calling (otherwise `ai_fallback: true` uses real DB/Redis tools).
