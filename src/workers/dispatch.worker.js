import crypto from 'node:crypto';
import { Worker } from 'bullmq';
import {
  bullWorkerConnection,
  redis,
  riderGeoKey,
  riderAliveKey,
} from '../redis/client.js';
import { pool, withTransaction } from '../db/pool.js';
import { env } from '../config/env.js';
import {
  DISPATCH_QUEUE_NAME,
  enqueueOrderDispatch,
  enqueueOfferTimeout,
} from '../queues/dispatch.queue.js';
import { publishOrderEvent } from '../realtime/tracking.pubsub.js';
import { recordStatusHistory } from '../modules/orders/orders.service.js';

let dispatchWorker = null;

// Search radius starts at 5 km, then expands to 10 km if no eligible rider found
const SEARCH_RADII_KM = [5, 10];

async function findNearestEligibleRider({ lng, lat, excludedRiderIds }) {
  const excludedSet = new Set(excludedRiderIds || []);

  for (const radiusKm of SEARCH_RADII_KM) {
    const geoResults = await redis.geosearch(
      riderGeoKey(),
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'WITHDIST',
      'COUNT',
      50
    );

    if (!geoResults || geoResults.length === 0) {
      continue;
    }

    // Keep only riders with a live rider:alive:<id> TTL key in Redis
    const aliveCandidates = [];
    for (const [riderId, distanceRaw] of geoResults) {
      if (excludedSet.has(riderId)) continue;
      const alive = await redis.exists(riderAliveKey(riderId));
      if (alive === 1) {
        aliveCandidates.push({
          riderId,
          distanceKm: Number.parseFloat(distanceRaw),
          radiusKm,
        });
      }
    }

    if (aliveCandidates.length === 0) {
      continue;
    }

    // Confirm real capacity in PostgreSQL (active_orders < capacity)
    const candidateIds = aliveCandidates.map((c) => c.riderId);
    const availRes = await pool.query(
      `SELECT id FROM riders
       WHERE id = ANY($1::uuid[])
         AND active_orders < capacity`,
      [candidateIds]
    );
    const availableSet = new Set(availRes.rows.map((r) => r.id));
    const chosen = aliveCandidates.find((c) => availableSet.has(c.riderId));
    if (chosen) {
      return chosen;
    }
  }

  return null;
}

async function escalateNoRider(orderId, reason) {
  const escalated = await withTransaction(async (client) => {
    const res = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (res.rows.length === 0) return null;
    const order = res.rows[0];
    if (order.status !== 'READY' || order.rider_id) return null;
    if (order.dispatch_status === 'ESCALATED_NO_RIDER') return null;

    const upd = await client.query(
      `UPDATE orders
       SET dispatch_status = 'ESCALATED_NO_RIDER',
           delay_reason = 'NO_RIDER_AVAILABLE',
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId]
    );

    await recordStatusHistory(client, {
      orderId,
      fromStatus: order.status,
      toStatus: order.status,
      actorRole: 'system',
      reason,
      metadata: {
        dispatch_status: 'ESCALATED_NO_RIDER',
        delay_reason: 'NO_RIDER_AVAILABLE',
      },
    });

    return upd.rows[0];
  });

  if (escalated) {
    await publishOrderEvent(orderId, 'dispatch_alert', {
      order_id: orderId,
      status: escalated.status,
      dispatch_status: 'ESCALATED_NO_RIDER',
      delay_reason: 'NO_RIDER_AVAILABLE',
      message: reason,
    }).catch(() => {});
  }
}

async function handleDispatchOrderJob(job) {
  const { orderId, excludedRiderIds = [] } = job.data;

  const orderRes = await pool.query('SELECT * FROM orders WHERE id = $1', [
    orderId,
  ]);
  if (orderRes.rows.length === 0) {
    return { skipped: true, reason: 'order_not_found' };
  }

  const order = orderRes.rows[0];
  if (
    order.status !== 'READY' ||
    order.rider_id ||
    order.dispatch_status === 'ESCALATED_NO_RIDER'
  ) {
    return { skipped: true, reason: `order_${order.status}_${order.dispatch_status}` };
  }

  const readyAtMs = order.ready_at
    ? new Date(order.ready_at).getTime()
    : Date.now();
  const elapsedMs = Date.now() - readyAtMs;

  if (elapsedMs >= env.DISPATCH_MAX_MS) {
    await escalateNoRider(
      orderId,
      `Dispatch cap of ${env.DISPATCH_MAX_MS}ms exceeded with no rider accepting.`
    );
    return { escalated: true, reason: 'dispatch_max_exceeded' };
  }

  // Avoid creating a second simultaneous PENDING offer for the same order
  const activeOfferRes = await pool.query(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId]
  );
  if (activeOfferRes.rows.length > 0) {
    return { skipped: true, reason: 'pending_offer_exists' };
  }

  const candidate = await findNearestEligibleRider({
    lng: order.pickup_lng,
    lat: order.pickup_lat,
    excludedRiderIds,
  });

  const remainingMs = env.DISPATCH_MAX_MS - (Date.now() - readyAtMs);
  if (remainingMs <= 0) {
    await escalateNoRider(
      orderId,
      `Dispatch cap of ${env.DISPATCH_MAX_MS}ms exceeded with no available rider.`
    );
    return { escalated: true, reason: 'dispatch_max_exceeded' };
  }

  if (!candidate) {
    const retryDelay = Math.min(2000, Math.max(250, remainingMs));
    await enqueueOrderDispatch(orderId, {
      excludedRiderIds,
      delayMs: retryDelay,
      jobId: `dispatch-retry-${orderId}-${Date.now()}`,
    });
    return { requeued: true, retryDelay };
  }

  const offerId = crypto.randomUUID();
  const offerTimeoutMs = Math.min(env.OFFER_TIMEOUT_MS, Math.max(200, remainingMs));
  const expiresAt = new Date(Date.now() + offerTimeoutMs);

  try {
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, radius_km, expires_at)
         VALUES ($1, $2, $3, 'PENDING', $4, $5, $6)`,
        [
          offerId,
          orderId,
          candidate.riderId,
          candidate.distanceKm,
          candidate.radiusKm,
          expiresAt,
        ]
      );
      await client.query(
        `UPDATE orders
         SET dispatch_status = 'OFFERED', updated_at = NOW()
         WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
        [orderId]
      );
    });
  } catch (err) {
    if (err.code === '23505') {
      return { skipped: true, reason: 'offer_unique_conflict' };
    }
    throw err;
  }

  await publishOrderEvent(orderId, 'dispatch_offer_sent', {
    offer_id: offerId,
    order_id: orderId,
    rider_id: candidate.riderId,
    distance_km: candidate.distanceKm,
    radius_km: candidate.radiusKm,
    expires_at: expiresAt.toISOString(),
  }).catch(() => {});

  const nextExcluded = [...new Set([...excludedRiderIds, candidate.riderId])];
  await enqueueOfferTimeout(
    {
      offerId,
      orderId,
      riderId: candidate.riderId,
      excludedRiderIds: nextExcluded,
    },
    offerTimeoutMs
  );

  return { offered: true, offerId, riderId: candidate.riderId, radiusKm: candidate.radiusKm };
}

async function handleOfferTimeoutJob(job) {
  const { offerId, orderId, riderId, excludedRiderIds = [] } = job.data;

  // Expire ONLY if still PENDING
  const expiredRes = await pool.query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE id = $1 AND status = 'PENDING'
     RETURNING id`,
    [offerId]
  );

  if (expiredRes.rowCount === 0) {
    return { skipped: true, reason: 'offer_already_resolved' };
  }

  await publishOrderEvent(orderId, 'offer_expired', {
    offer_id: offerId,
    order_id: orderId,
    rider_id: riderId,
  }).catch(() => {});

  const orderRes = await pool.query(
    'SELECT status, rider_id, ready_at, dispatch_status FROM orders WHERE id = $1',
    [orderId]
  );
  if (orderRes.rows.length === 0) return { expired: true };

  const order = orderRes.rows[0];
  if (
    order.status !== 'READY' ||
    order.rider_id ||
    order.dispatch_status === 'ESCALATED_NO_RIDER'
  ) {
    return { expired: true, stopped: true };
  }

  const readyAtMs = order.ready_at ? new Date(order.ready_at).getTime() : Date.now();
  if (Date.now() - readyAtMs >= env.DISPATCH_MAX_MS) {
    await escalateNoRider(
      orderId,
      `Dispatch cap of ${env.DISPATCH_MAX_MS}ms exceeded after offer timeout.`
    );
    return { expired: true, escalated: true };
  }

  await pool.query(
    `UPDATE orders SET dispatch_status = 'SEARCHING', updated_at = NOW()
     WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId]
  );

  await enqueueOrderDispatch(orderId, {
    excludedRiderIds,
    delayMs: 0,
    jobId: `dispatch-after-${offerId}`,
  });

  return { expired: true, nextScheduled: true };
}

// Removes silent (>60s, no rider:alive:<id> key) riders from riders:geo
export async function sweepStaleRiders() {
  const members = await redis.zrange(riderGeoKey(), 0, -1);
  if (!members || members.length === 0) {
    return { checked: 0, removed: 0 };
  }

  const staleIds = [];
  for (const riderId of members) {
    const alive = await redis.exists(riderAliveKey(riderId));
    if (alive !== 1) {
      staleIds.push(riderId);
    }
  }

  if (staleIds.length > 0) {
    await redis.zrem(riderGeoKey(), ...staleIds);
  }

  return { checked: members.length, removed: staleIds.length };
}

export function startDispatchWorker() {
  if (dispatchWorker) return dispatchWorker;

  dispatchWorker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-order') {
        return handleDispatchOrderJob(job);
      }
      if (job.name === 'offer-timeout') {
        return handleOfferTimeoutJob(job);
      }
      if (job.name === 'sweep-stale-riders') {
        return sweepStaleRiders();
      }
      throw new Error(`Unknown dispatch job type: ${job.name}`);
    },
    {
      connection: bullWorkerConnection,
      concurrency: 15,
    }
  );

  dispatchWorker.on('completed', (job) => {
    if (job.name !== 'sweep-stale-riders') {
      console.log(`[dispatch-worker] completed ${job.name} (${job.id})`);
    }
  });

  dispatchWorker.on('failed', (job, err) => {
    console.error(
      `[dispatch-worker] failed ${job?.name} (${job?.id}):`,
      err.message
    );
  });

  return dispatchWorker;
}

export async function stopDispatchWorker() {
  if (!dispatchWorker) return;
  await dispatchWorker.close();
  dispatchWorker = null;
}
