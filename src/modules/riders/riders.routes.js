import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool.js';
import { env } from '../../config/env.js';
import {
  redis,
  riderGeoKey,
  riderAliveKey,
  riderLocKey,
  riderActiveOrdersKey,
} from '../../redis/client.js';
import { AppError } from '../../middleware/error.js';
import { requireAuth } from '../../middleware/auth.js';
import { validateBody, validateParams } from '../../middleware/validate.js';
import { publishOrderEvent } from '../../realtime/tracking.pubsub.js';
import { enqueueOrderDispatch } from '../../queues/dispatch.queue.js';
import {
  mapOrderRow,
  recordStatusHistory,
  calculateEtaMinutes,
  orderGeoCacheKey,
} from '../orders/orders.service.js';

const router = Router();

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

function assertRiderOrAdmin(req, riderId) {
  if (req.user.role === 'admin') return;
  if (req.user.role === 'rider' && req.user.id === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You may only access your own rider resources.');
}

// POST /api/riders/:id/location — pure Redis hot path (NO Postgres writes/reads)
router.post(
  '/:id/location',
  requireAuth,
  validateParams(riderIdParamsSchema),
  validateBody(locationPingSchema),
  async (req, res) => {
    const riderId = req.validatedParams.id;
    assertRiderOrAdmin(req, riderId);

    const { lat, lng } = req.validatedBody;
    const nowIso = new Date().toISOString();

    // Single Redis pipeline: GEOADD riders:geo, SET rider:alive:<id> 1 EX 60, HSET rider:loc:<id>
    await redis
      .pipeline()
      .geoadd(riderGeoKey(), lng, lat, riderId)
      .set(riderAliveKey(riderId), '1', 'EX', env.RIDER_TTL_SECONDS)
      .hset(riderLocKey(riderId), {
        lat: String(lat),
        lng: String(lng),
        updated_at: nowIso,
      })
      .expire(riderLocKey(riderId), env.RIDER_TTL_SECONDS)
      .exec();

    // Publish location_update + live ETA for any active assigned orders (pure Redis)
    const activeOrderIds = await redis.smembers(riderActiveOrdersKey(riderId));
    let published = 0;

    if (activeOrderIds.length > 0) {
      await Promise.all(
        activeOrderIds.map(async (orderId) => {
          const geo = await redis.hgetall(orderGeoCacheKey(orderId));
          let etaMinutes = null;
          if (geo && geo.delivery_lat && geo.delivery_lng) {
            etaMinutes = calculateEtaMinutes(
              lat,
              lng,
              Number(geo.delivery_lat),
              Number(geo.delivery_lng)
            );
          }

          await publishOrderEvent(orderId, 'location_update', {
            rider_id: riderId,
            lat,
            lng,
            eta_minutes: etaMinutes,
            updated_at: nowIso,
          }).catch(() => {});
          published++;
        })
      );
    }

    res.json({
      ok: true,
      rider_id: riderId,
      lat,
      lng,
      ttl_seconds: env.RIDER_TTL_SECONDS,
      active_orders_notified: published,
    });
  }
);

// GET /api/riders/:id/offers — returns exact { offers: [{ offer_id, order_id, ... }] }
router.get(
  '/:id/offers',
  requireAuth,
  validateParams(riderIdParamsSchema),
  async (req, res) => {
    const riderId = req.validatedParams.id;
    assertRiderOrAdmin(req, riderId);

    const offersRes = await pool.query(
      `SELECT d.id, d.order_id, d.rider_id, d.status, d.distance_km, d.radius_km,
              d.expires_at, d.created_at,
              o.status AS order_status, o.total, o.pickup_lat, o.pickup_lng,
              o.delivery_lat, o.delivery_lng, o.eta_minutes
       FROM dispatch_offers d
       JOIN orders o ON o.id = d.order_id
       WHERE d.rider_id = $1
         AND d.status = 'PENDING'
         AND d.expires_at > NOW()
         AND o.status = 'READY'
         AND o.rider_id IS NULL
       ORDER BY d.created_at DESC`,
      [riderId]
    );

    res.json({
      offers: offersRes.rows.map((row) => ({
        offer_id: row.id,
        order_id: row.order_id,
        rider_id: row.rider_id,
        status: row.status,
        distance_km: row.distance_km,
        radius_km: row.radius_km,
        expires_at: row.expires_at,
        created_at: row.created_at,
        order: {
          id: row.order_id,
          status: row.order_status,
          total: Number(row.total),
          pickup_lat: row.pickup_lat,
          pickup_lng: row.pickup_lng,
          delivery_lat: row.delivery_lat,
          delivery_lng: row.delivery_lng,
          eta_minutes: row.eta_minutes,
        },
      })),
    });
  }
);

// POST /api/riders/:id/offers/:offerId/accept — atomic, race-condition-proof accept
router.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  validateParams(offerParamsSchema),
  async (req, res) => {
    const { id: riderId, offerId } = req.validatedParams;
    assertRiderOrAdmin(req, riderId);

    // Check rider presence in Redis first
    const isAlive = await redis.exists(riderAliveKey(riderId));
    if (isAlive !== 1) {
      throw new AppError(
        409,
        'RIDER_OFFLINE',
        'Rider has no active location heartbeat in Redis (silent > 60s).'
      );
    }

    // Fetch orderId before transaction so every lock follows order -> offer -> rider
    const lookupRes = await pool.query(
      'SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1',
      [offerId]
    );
    if (lookupRes.rows.length === 0) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found.');
    }
    const { order_id: orderId, rider_id: offerRiderId } = lookupRes.rows[0];
    if (offerRiderId !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to this rider.');
    }

    const result = await withTransaction(async (client) => {
      // 1. Lock order row FIRST
      const orderRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId]
      );
      if (orderRes.rows.length === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      const order = orderRes.rows[0];

      // 2. Lock offer row SECOND
      const offerRes = await client.query(
        'SELECT * FROM dispatch_offers WHERE id = $1 AND order_id = $2 FOR UPDATE',
        [offerId, orderId]
      );
      const offer = offerRes.rows[0];

      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'This dispatch offer has expired.');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(
          409,
          'OFFER_ALREADY_RESOLVED',
          `This offer is already ${offer.status}.`
        );
      }
      if (new Date(offer.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
          [offerId]
        );
        throw new AppError(409, 'OFFER_EXPIRED', 'This dispatch offer has expired.');
      }

      if (order.rider_id) {
        throw new AppError(
          409,
          'OFFER_ALREADY_RESOLVED',
          'Order has already been assigned to another rider.'
        );
      }
      if (order.status !== 'READY') {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Order cannot be accepted in status ${order.status}.`
        );
      }

      // 3. Lock rider row THIRD (prevents exceeding capacity under concurrent accepts)
      const riderRes = await client.query(
        'SELECT * FROM riders WHERE id = $1 FOR UPDATE',
        [riderId]
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');
      }
      if (rider.active_orders >= rider.capacity) {
        throw new AppError(
          409,
          'RIDER_AT_CAPACITY',
          `Rider is already at maximum capacity (${rider.active_orders}/${rider.capacity}).`
        );
      }

      // Atomically accept offer, expire siblings, assign order, increment active_orders
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'ACCEPTED', responded_at = NOW()
         WHERE id = $1`,
        [offerId]
      );
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
        [orderId, offerId]
      );
      await client.query(
        `UPDATE riders
         SET active_orders = active_orders + 1
         WHERE id = $1`,
        [riderId]
      );
      const updOrderRes = await client.query(
        `UPDATE orders
         SET rider_id = $2,
             dispatch_status = 'ASSIGNED',
             delay_reason = NULL,
             assigned_at = NOW(),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, riderId]
      );

      await recordStatusHistory(client, {
        orderId,
        fromStatus: order.status,
        toStatus: order.status,
        actorId: riderId,
        actorRole: req.user.role,
        reason: 'Rider accepted dispatch offer',
        metadata: { offer_id: offerId, rider_id: riderId },
      });

      return {
        order: mapOrderRow(updOrderRes.rows[0]),
        riderActiveOrders: rider.active_orders + 1,
        riderCapacity: rider.capacity,
      };
    });

    // Cache order coordinates in Redis so 5s location pings compute ETA without hitting Postgres
    await redis
      .pipeline()
      .sadd(riderActiveOrdersKey(riderId), orderId)
      .hset(orderGeoCacheKey(orderId), {
        pickup_lat: String(result.order.pickup_lat),
        pickup_lng: String(result.order.pickup_lng),
        delivery_lat: String(result.order.delivery_lat),
        delivery_lng: String(result.order.delivery_lng),
      })
      .expire(orderGeoCacheKey(orderId), 6 * 3600)
      .exec()
      .catch(() => {});

    await publishOrderEvent(orderId, 'rider_assigned', {
      order_id: orderId,
      rider_id: riderId,
      offer_id: offerId,
      dispatch_status: 'ASSIGNED',
      eta_minutes: result.order.eta_minutes,
    }).catch(() => {});

    res.json({
      accepted: true,
      offer_id: offerId,
      order_id: orderId,
      rider_id: riderId,
      active_orders: result.riderActiveOrders,
      capacity: result.riderCapacity,
      order: result.order,
    });
  }
);

// POST /api/riders/:id/offers/:offerId/reject
router.post(
  '/:id/offers/:offerId/reject',
  requireAuth,
  validateParams(offerParamsSchema),
  async (req, res) => {
    const { id: riderId, offerId } = req.validatedParams;
    assertRiderOrAdmin(req, riderId);

    const outcome = await withTransaction(async (client) => {
      const offerRes = await client.query(
        'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
        [offerId]
      );
      if (offerRes.rows.length === 0) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found.');
      }
      const offer = offerRes.rows[0];
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to this rider.');
      }
      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'This offer has already expired.');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(
          409,
          'OFFER_ALREADY_RESOLVED',
          `This offer is already ${offer.status}.`
        );
      }

      await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );

      const triedRes = await client.query(
        'SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1',
        [offer.order_id]
      );
      const orderRes = await client.query(
        'SELECT status, rider_id FROM orders WHERE id = $1',
        [offer.order_id]
      );

      return {
        orderId: offer.order_id,
        excludedRiderIds: triedRes.rows.map((r) => r.rider_id),
        order: orderRes.rows[0],
      };
    });

    await publishOrderEvent(outcome.orderId, 'offer_rejected', {
      offer_id: offerId,
      rider_id: riderId,
    }).catch(() => {});

    if (
      outcome.order &&
      outcome.order.status === 'READY' &&
      !outcome.order.rider_id
    ) {
      await enqueueOrderDispatch(outcome.orderId, {
        excludedRiderIds: outcome.excludedRiderIds,
        jobId: `dispatch-reject-${offerId}`,
      });
    }

    res.json({
      rejected: true,
      offer_id: offerId,
      order_id: outcome.orderId,
    });
  }
);

export default router;
