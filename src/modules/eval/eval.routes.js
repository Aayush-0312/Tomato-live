import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import {
  redis,
  riderGeoKey,
  riderAliveKey,
  riderLocKey,
} from '../../redis/client.js';
import { validateBody } from '../../middleware/validate.js';
import { signToken } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';

const router = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(200).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

// Gated ONLY by ENABLE_EVAL_HOOKS=true (returns 404 when false/unset; NO secret or JWT required)
function requireEvalEnabled(req, res, next) {
  if (!env.enableEvalHooks) {
    return next(
      new AppError(404, 'NOT_FOUND', `Route not found: ${req.method} ${req.originalUrl}`)
    );
  }
  return next();
}

// POST /api/eval/actors
router.post('/actors', requireEvalEnabled, validateBody(evalActorsSchema), async (req, res) => {
  const { riders, restaurants, customers, near, rider_capacity } = req.validatedBody;
  const tag = crypto.randomBytes(4).toString('hex');
  const passwordHash = await bcrypt.hash('eval-pass-123', 4);
  const nowIso = new Date().toISOString();

  const created = await withTransaction(async (client) => {
    const outRiders = [];
    const outRestaurants = [];
    const outCustomers = [];

    for (let i = 0; i < riders; i++) {
      const id = crypto.randomUUID();
      const email = `rider-${tag}-${i + 1}@eval.tomato.local`;
      const name = `Eval Rider ${i + 1}`;
      // Small deterministic jitter near `near` so riders are within 5 km
      const lat = near.lat + ((i % 7) - 3) * 0.0015;
      const lng = near.lng + ((Math.floor(i / 7) % 7) - 3) * 0.0015;

      await client.query(
        `INSERT INTO users (id, email, name, password_hash, role)
         VALUES ($1, $2, $3, $4, 'rider')`,
        [id, email, name, passwordHash]
      );
      await client.query(
        `INSERT INTO riders (id, user_id, vehicle_type, capacity, active_orders, last_lat, last_lng, last_seen_at)
         VALUES ($1, $1, 'bike', $2, 0, $3, $4, NOW())`,
        [id, rider_capacity, lat, lng]
      );

      outRiders.push({
        id,
        token: signToken({ id, email, name, role: 'rider' }),
        capacity: rider_capacity,
        _lat: lat,
        _lng: lng,
      });
    }

    for (let i = 0; i < restaurants; i++) {
      const ownerId = crypto.randomUUID();
      const restId = crypto.randomUUID();
      const email = `restaurant-${tag}-${i + 1}@eval.tomato.local`;
      const name = `Eval Restaurant ${i + 1}`;
      const lat = near.lat + (i * 0.001);
      const lng = near.lng + (i * 0.001);

      await client.query(
        `INSERT INTO users (id, email, name, password_hash, role)
         VALUES ($1, $2, $3, $4, 'restaurant')`,
        [ownerId, email, name, passwordHash]
      );
      await client.query(
        `INSERT INTO restaurants (id, owner_id, name, lat, lng, avg_prep_minutes)
         VALUES ($1, $2, $3, $4, $5, 12)`,
        [restId, ownerId, name, lat, lng]
      );

      outRestaurants.push({
        id: restId,
        token: signToken({ id: ownerId, email, name, role: 'restaurant' }),
      });
    }

    for (let i = 0; i < customers; i++) {
      const id = crypto.randomUUID();
      const email = `customer-${tag}-${i + 1}@eval.tomato.local`;
      const name = `Eval Customer ${i + 1}`;

      await client.query(
        `INSERT INTO users (id, email, name, password_hash, role)
         VALUES ($1, $2, $3, $4, 'customer')`,
        [id, email, name, passwordHash]
      );

      outCustomers.push({
        id,
        token: signToken({ id, email, name, role: 'customer' }),
      });
    }

    return { outRiders, outRestaurants, outCustomers };
  });

  // Seed riders into Redis GEO + rider:alive:<id> TTL 60s + rider:loc:<id> hash
  if (created.outRiders.length > 0) {
    const pipeline = redis.pipeline();
    for (const r of created.outRiders) {
      pipeline.geoadd(riderGeoKey(), r._lng, r._lat, r.id);
      pipeline.set(riderAliveKey(r.id), '1', 'EX', env.RIDER_TTL_SECONDS);
      pipeline.hset(riderLocKey(r.id), {
        lat: String(r._lat),
        lng: String(r._lng),
        updated_at: nowIso,
      });
      pipeline.expire(riderLocKey(r.id), env.RIDER_TTL_SECONDS);
    }
    await pipeline.exec();
  }

  res.status(201).json({
    riders: created.outRiders.map(({ id, token, capacity }) => ({
      id,
      token,
      capacity,
    })),
    restaurants: created.outRestaurants,
    customers: created.outCustomers,
  });
});

export default router;
