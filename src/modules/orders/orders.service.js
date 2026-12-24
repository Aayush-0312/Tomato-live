import crypto from 'node:crypto';
import { pool, withTransaction } from '../../db/pool.js';
import { redis, riderActiveOrdersKey } from '../../redis/client.js';
import { AppError } from '../../middleware/error.js';
import { publishOrderEvent } from '../../realtime/tracking.pubsub.js';
import { enqueueOrderDispatch } from '../../queues/dispatch.queue.js';
import { canTransition } from './order.state.js';

export function orderGeoCacheKey(orderId) {
  return `order:geo:${orderId}`;
}

export function mapOrderRow(row) {
  if (!row) return null;
  const total = Number(row.total);
  return {
    id: row.id,
    status: row.status,
    total,
    dispatch_status: row.dispatch_status,
    delay_reason: row.delay_reason,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items,
    currency: row.currency,
    pickup_lat: row.pickup_lat,
    pickup_lng: row.pickup_lng,
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    delivery_address: row.delivery_address,
    payment_status: row.payment_status,
    razorpay_order_id: row.razorpay_order_id || null,
    razorpay_payment_id: row.razorpay_payment_id || null,
    eta_minutes: row.eta_minutes,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Required formula: Haversine * 1.3 / 25 km/h, minimum 1 minute
export function calculateEtaMinutes(lat1, lng1, lat2, lng2) {
  const roadKm = haversineKm(lat1, lng1, lat2, lng2) * 1.3;
  return Math.max(1, Math.ceil((roadKm / 25) * 60));
}

export async function recordStatusHistory(
  client,
  { orderId, fromStatus, toStatus, actorId = null, actorRole = 'system', reason = null, metadata = {} }
) {
  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [orderId, fromStatus, toStatus, actorId, actorRole, reason, JSON.stringify(metadata)]
  );
}

export async function createOrder({ customerId, idempotencyKey, input }) {
  // Fast-path idempotency check before inserting
  const existing = await pool.query(
    'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, idempotencyKey]
  );
  if (existing.rows.length > 0) {
    return { order: mapOrderRow(existing.rows[0]), duplicate: true };
  }

  const restaurantId = input.restaurant_id || input.restaurantId || null;
  let pickup = input.pickup || null;

  if (restaurantId) {
    const restRes = await pool.query(
      'SELECT id, lat, lng FROM restaurants WHERE id = $1',
      [restaurantId]
    );
    if (restRes.rows.length === 0) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found.');
    }
    pickup = pickup || { lat: restRes.rows[0].lat, lng: restRes.rows[0].lng };
  }

  if (!pickup) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Provide either restaurant_id or pickup coordinates { lat, lng }.'
    );
  }

  const deliveryLat = input.dropoff ? input.dropoff.lat : input.delivery_lat;
  const deliveryLng = input.dropoff ? input.dropoff.lng : input.delivery_lng;

  if (typeof deliveryLat !== 'number' || typeof deliveryLng !== 'number') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Provide either dropoff { lat, lng } or delivery_lat/delivery_lng.'
    );
  }

  // Server computes total NUMERIC(12,2) from validated items (never trusts client total)
  const normalizedItems = input.items.map((item) => ({
    name: item.name,
    qty: item.qty,
    price: Number(Number(item.price).toFixed(2)),
  }));
  const computedTotal = Number(
    normalizedItems
      .reduce((sum, item) => sum + item.qty * item.price, 0)
      .toFixed(2)
  );

  const etaMinutes = calculateEtaMinutes(
    pickup.lat,
    pickup.lng,
    deliveryLat,
    deliveryLng
  );
  const orderId = crypto.randomUUID();

  try {
    const order = await withTransaction(async (client) => {
      const insertRes = await client.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, idempotency_key, status, dispatch_status,
          items, total, currency, pickup_lat, pickup_lng, delivery_lat, delivery_lng,
          delivery_address, payment_status, eta_minutes
        ) VALUES ($1,$2,$3,$4,'PLACED','IDLE',$5::jsonb,$6,$7,$8,$9,$10,$11,$12,'UNPAID',$13)
        RETURNING *`,
        [
          orderId,
          customerId,
          restaurantId,
          idempotencyKey,
          JSON.stringify(normalizedItems),
          computedTotal,
          input.currency || 'INR',
          pickup.lat,
          pickup.lng,
          deliveryLat,
          deliveryLng,
          input.delivery_address || input.deliveryAddress || null,
          etaMinutes,
        ]
      );

      await recordStatusHistory(client, {
        orderId,
        fromStatus: null,
        toStatus: 'PLACED',
        actorId: customerId,
        actorRole: 'customer',
        reason: 'Order placed',
      });

      return mapOrderRow(insertRes.rows[0]);
    });

    await publishOrderEvent(order.id, 'status_update', {
      status: order.status,
      total: order.total,
      eta_minutes: order.eta_minutes,
    }).catch(() => {});

    return { order, duplicate: false };
  } catch (err) {
    // Handle concurrent duplicate (customer_id, idempotency_key) race cleanly
    if (err.code === '23505') {
      const replay = await pool.query(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
        [customerId, idempotencyKey]
      );
      if (replay.rows.length > 0) {
        return { order: mapOrderRow(replay.rows[0]), duplicate: true };
      }
    }
    throw err;
  }
}

export async function getOrderById(orderId) {
  const res = await pool.query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rows.length === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  }
  return mapOrderRow(res.rows[0]);
}

export async function getOrderHistory(orderId) {
  await getOrderById(orderId);
  const res = await pool.query(
    `SELECT id, order_id, from_status, to_status, actor_id, actor_role, reason, metadata, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId]
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    order_id: r.order_id,
    from_status: r.from_status,
    to_status: r.to_status,
    actor_id: r.actor_id,
    actor_role: r.actor_role,
    reason: r.reason,
    metadata: r.metadata,
    created_at: r.created_at,
  }));
}

export async function canUserAccessOrder(user, order) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customer_id === user.id) return true;
  if (user.role === 'rider' && order.rider_id === user.id) return true;
  if (user.role === 'restaurant') {
    if (!order.restaurant_id) return true;
    const restRes = await pool.query(
      'SELECT owner_id FROM restaurants WHERE id = $1',
      [order.restaurant_id]
    );
    return restRes.rows.length === 0 || restRes.rows[0].owner_id === user.id;
  }
  return false;
}

export async function transitionOrderStatusViaHttp({
  orderId,
  toStatus,
  user,
  reason = null,
}) {
  const outcome = await withTransaction(async (client) => {
    // Consistent lock order: order -> rider
    const res = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (res.rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }

    const current = res.rows[0];
    const fromStatus = current.status;

    // Authorization checks per role/order ownership
    const isAdmin = user.role === 'admin';
    const isCustomerOwner = user.role === 'customer' && current.customer_id === user.id;
    const isAssignedRider = user.role === 'rider' && current.rider_id === user.id;
    let isRestaurantOwner = false;
    if (user.role === 'restaurant') {
      if (!current.restaurant_id) {
        isRestaurantOwner = true;
      } else {
        const restRes = await client.query(
          'SELECT owner_id FROM restaurants WHERE id = $1',
          [current.restaurant_id]
        );
        isRestaurantOwner =
          restRes.rows.length > 0 && restRes.rows[0].owner_id === user.id;
      }
    }

    if (!isAdmin && !isCustomerOwner && !isAssignedRider && !isRestaurantOwner) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to update this order.');
    }

    // Rule: PLACED -> ACCEPTED is ONLY allowed via HMAC payment webhook
    if (toStatus === 'ACCEPTED') {
      throw new AppError(
        409,
        'ILLEGAL_TRANSITION',
        'Orders can only move from PLACED to ACCEPTED via verified payment webhook.',
        { fromStatus, toStatus }
      );
    }

    // Rule: explicit CANCELLED permissions
    if (toStatus === 'CANCELLED') {
      if (fromStatus === 'PICKED_UP' || fromStatus === 'DELIVERED') {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Cannot cancel order in status ${fromStatus}.`,
          { fromStatus, toStatus }
        );
      }
      if (fromStatus === 'CANCELLED') {
        return {
          order: mapOrderRow(current),
          changed: false,
          fromStatus,
          enqueueDispatch: false,
          releasedRiderId: null,
        };
      }
      if (!isAdmin) {
        if (!['PLACED', 'ACCEPTED'].includes(fromStatus)) {
          throw new AppError(
            409,
            'ILLEGAL_TRANSITION',
            `Only admin may cancel an order in status ${fromStatus}.`,
            { fromStatus, toStatus }
          );
        }
        if (!isCustomerOwner && !isRestaurantOwner) {
          throw new AppError(403, 'FORBIDDEN', 'Only customer, restaurant, or admin can cancel.');
        }
      }
    } else {
      if (fromStatus === toStatus) {
        return {
          order: mapOrderRow(current),
          changed: false,
          fromStatus,
          enqueueDispatch: false,
          releasedRiderId: null,
        };
      }
      if (!canTransition(fromStatus, toStatus)) {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Illegal transition from ${fromStatus} to ${toStatus}.`,
          { fromStatus, toStatus }
        );
      }
      if (toStatus === 'READY' && !(isRestaurantOwner || isAdmin)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can mark an order READY.');
      }
      if ((toStatus === 'PICKED_UP' || toStatus === 'DELIVERED') && !(isAssignedRider || isAdmin)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can update pickup/delivery.');
      }
    }

    const extraSets = [];
    let enqueueDispatch = false;
    let releasedRiderId = null;

    if (toStatus === 'READY') {
      extraSets.push(`ready_at = COALESCE(ready_at, NOW())`);
      extraSets.push(`dispatch_status = 'SEARCHING'`);
      extraSets.push(`delay_reason = NULL`);
      enqueueDispatch = !current.rider_id;
    } else if (toStatus === 'PICKED_UP') {
      extraSets.push(`picked_up_at = NOW()`);
    } else if (toStatus === 'DELIVERED') {
      extraSets.push(`delivered_at = NOW()`);
      releasedRiderId = current.rider_id || null;
    } else if (toStatus === 'CANCELLED') {
      extraSets.push(`cancelled_at = NOW()`);
      extraSets.push(`dispatch_status = 'CANCELLED'`);
      releasedRiderId = current.rider_id || null;
    }

    const updRes = await client.query(
      `UPDATE orders
       SET status = $2,
           version = version + 1,
           updated_at = NOW()
           ${extraSets.length ? ', ' + extraSets.join(', ') : ''}
       WHERE id = $1
       RETURNING *`,
      [orderId, toStatus]
    );

    // Expire any pending offers if order is cancelled
    if (toStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    // Atomically release rider capacity (consistent lock order: order -> rider)
    if (releasedRiderId) {
      await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [
        releasedRiderId,
      ]);
      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(active_orders - 1, 0)
         WHERE id = $1`,
        [releasedRiderId]
      );
    }

    await recordStatusHistory(client, {
      orderId,
      fromStatus,
      toStatus,
      actorId: user.id,
      actorRole: user.role,
      reason: reason || `Status changed to ${toStatus} by ${user.role}`,
    });

    return {
      order: mapOrderRow(updRes.rows[0]),
      changed: true,
      fromStatus,
      enqueueDispatch,
      releasedRiderId,
    };
  });

  if (outcome.changed) {
    // Clean up hot-path Redis active order cache when rider finishes or cancels
    if (outcome.releasedRiderId) {
      await redis
        .pipeline()
        .srem(riderActiveOrdersKey(outcome.releasedRiderId), orderId)
        .del(orderGeoCacheKey(orderId))
        .exec()
        .catch(() => {});
    }

    await publishOrderEvent(orderId, 'status_update', {
      from_status: outcome.fromStatus,
      status: outcome.order.status,
      dispatch_status: outcome.order.dispatch_status,
      rider_id: outcome.order.rider_id,
      reason: reason || null,
    }).catch(() => {});

    // Dispatch asynchronously AFTER DB commit (never synchronously in HTTP)
    if (outcome.enqueueDispatch) {
      await enqueueOrderDispatch(orderId);
    }
  }

  return outcome.order;
}
