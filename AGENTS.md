# AGENTS.md — Tomato Live Backend

## Stack & Architecture Rules
- **Runtime:** Node.js 22+ plain JavaScript with ES Modules (`"type": "module"`). No TypeScript.
- **HTTP:** Express 5 (`express` 5.x). Rejected async route promises forward automatically to error middleware. Do NOT use Express 4 wildcard `*` route syntax (use Express 5 syntax such as `/{*splat}` or middleware fallthrough).
- **Database:** PostgreSQL via `pg` using parameterized SQL queries only (`$1, $2, ...`). No ORM. Enable SSL automatically when `DATABASE_URL` includes `sslmode=require` or `NODE_ENV=production` (unless connecting to a local/docker host without SSL required).
- **Redis & Queue:** `ioredis` + `bullmq` (v6+). Keep separate Redis connections for:
  1. general commands (`redis`),
  2. BullMQ queue/worker (`maxRetriesPerRequest: null`),
  3. Pub/Sub subscriber (`subscriber`).
- **Validation & Security:** `zod` for env and request validation, `jsonwebtoken` for JWT auth, `bcryptjs` for password hashing, Node built-in `crypto` (HMAC-SHA256 + `crypto.timingSafeEqual`) for payment webhook verification, `express-rate-limit` for rate limiting.
- **Raw Body Webhook:** Mount `POST /api/payments/webhook` with `express.raw({ type: 'application/json' })` BEFORE global `express.json()` so HMAC verification runs against exact raw bytes.
- **Error Contract:** Every error response uses:
  `{ "error": { "code": "ERROR_CODE", "message": "Human readable message", "details": null } }`
- **AI Support:** `@google/genai` using model `gemini-3.5-flash-lite` (do not use retired models). Always combine with a deterministic delay classifier and grounded fallback when `GEMINI_API_KEY` is missing or the API fails.
- **Testing:** Node built-in test runner (`node --test`).
- **Hosting:** Single Dockerized Node process (HTTP API + SSE gateway + BullMQ worker + Redis Pub/Sub subscriber) targeting Render + Neon Free Postgres + Redis/Key Value.

## Coding Style Notes (From Reference Archive)
Mirrored from the repo owner's Express and Redis reference files (`middleware.js`, `Proj1.js`, `04 otp-with-ttl`, `07 email-jobs-with-bullMQ`, `08 live-notifications-pubsub`):
- Use **simple, direct, readable JavaScript** — avoid heavy abstractions or unnecessary class hierarchies so every module is easy for a CSE student to read and explain.
- Write **small helper functions for Redis key names** (e.g. `riderGeoKey()`, `riderMetaKey(riderId)`, `offerKey(orderId, riderId)`) instead of scattering raw template strings across handlers.
- Use **named middleware functions** (e.g. `export function requireAuth(req, res, next)`, `export function errorHandler(err, req, res, next)`) for clear stack traces and readability.
- Add **short, practical inline comments** explaining intent, TTLs, SQL guards, and BullMQ options (e.g. `// rider presence expires in 60 seconds`, `// lock order row before checking status`).
- Keep **consistent `req, res, next` parameter naming** (upgraded from mixed `resp` in older Express scripts) and **ES Modules** (`import`/`export`, upgraded from CommonJS `require`).
- Separate **BullMQ queue setup** (`src/queues/dispatch.queue.js`) from **worker execution** (`src/workers/dispatch.worker.js`), attach `completed` and `failed` listeners on the worker, and configure retry `attempts` + exponential `backoff`.
- Use **Redis Pub/Sub subscriber error callbacks** and `subscriber.on('message', (channel, message) => ...)` with clean JSON parsing and safe error handling.
- Always **return early after sending an error response** (never call `res.send`/`res.json` twice on one request).
- Always read connection strings from validated `env` config with sensible local defaults (`redis://localhost:6379`).
