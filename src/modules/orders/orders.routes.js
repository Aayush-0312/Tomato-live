import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { redis, riderLocKey } from '../../redis/client.js';
import { validateBody, validateParams } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';
import { addSseClient } from '../../realtime/tracking.pubsub.js';
import { ORDER_STATUSES } from './order.state.js';
import {
  createOrder,
  getOrderById,
  getOrderHistory,
  canUserAccessOrder,
  mapOrderRow,
  transitionOrderStatusViaHttp,
} from './orders.service.js';

const router = Router();

const coordsSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const orderItemSchema = z.object({
  name: z.string().min(1).max(120),
  qty: z.number().int().positive().max(100),
  price: z.number().min(0).max(1000000),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid().optional(),
  restaurantId: z.string().uuid().optional(),
  pickup: coordsSchema.optional(),
  dropoff: coordsSchema.optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery_address: z.string().max(300).optional(),
  deliveryAddress: z.string().max(300).optional(),
  items: z.array(orderItemSchema).min(1).max(100),
  currency: z.string().min(3).max(3).default('INR'),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().max(300).optional(),
});

// POST /api/orders — role: customer, requires Idempotency-Key header
router.post('/', requireAuth, validateBody(createOrderSchema), async (req, res) => {
  if (req.user.role !== 'customer') {
    throw new AppError(403, 'FORBIDDEN', 'Only customers can place orders.');
  }

  const rawKey = req.headers['idempotency-key'];
  const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!idempotencyKey) {
    throw new AppError(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'Idempotency-Key header is required.'
    );
  }

  const { order, duplicate } = await createOrder({
    customerId: req.user.id,
    idempotencyKey,
    input: req.validatedBody,
  });

  res.status(duplicate ? 200 : 201).json(order);
});

// GET /api/orders — role-scoped order list (customer: own, restaurant: own, rider: assigned, admin: all)
router.get('/', requireAuth, async (req, res) => {
  let query;
  let params;

  if (req.user.role === 'customer') {
    query = 'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 100';
    params = [req.user.id];
  } else if (req.user.role === 'rider') {
    query = 'SELECT * FROM orders WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 100';
    params = [req.user.id];
  } else if (req.user.role === 'restaurant') {
    // Only return orders belonging to restaurants owned by this user
    query = `SELECT o.*
             FROM orders o
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE r.owner_id = $1
             ORDER BY o.created_at DESC
             LIMIT 100`;
    params = [req.user.id];
  } else {
    // admin sees all orders
    query = 'SELECT * FROM orders ORDER BY created_at DESC LIMIT 100';
    params = [];
  }

  const dbRes = await pool.query(query, params);
  res.json({
    orders: dbRes.rows.map(mapOrderRow),
  });
});

// GET /api/orders/:id — order JSON includes id, status, numeric total + live rider location
router.get('/:id', requireAuth, validateParams(orderIdParamsSchema), async (req, res) => {
  const order = await getOrderById(req.validatedParams.id);
  if (!(await canUserAccessOrder(req.user, order))) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order.');
  }

  let rider_location = null;
  if (order.rider_id) {
    const loc = await redis.hgetall(riderLocKey(order.rider_id));
    if (loc && loc.lat && loc.lng) {
      rider_location = {
        lat: Number(loc.lat),
        lng: Number(loc.lng),
        updated_at: loc.updated_at || null,
      };
    }
  }

  res.json({
    ...order,
    rider_location,
  });
});

// POST /api/orders/:id/status — exact contract endpoint
router.post(
  '/:id/status',
  requireAuth,
  validateParams(orderIdParamsSchema),
  validateBody(updateStatusSchema),
  async (req, res) => {
    const updated = await transitionOrderStatusViaHttp({
      orderId: req.validatedParams.id,
      toStatus: req.validatedBody.status,
      user: req.user,
      reason: req.validatedBody.reason || null,
    });
    res.json(updated);
  }
);

// GET /api/orders/:id/history
router.get(
  '/:id/history',
  requireAuth,
  validateParams(orderIdParamsSchema),
  async (req, res) => {
    const order = await getOrderById(req.validatedParams.id);
    if (!(await canUserAccessOrder(req.user, order))) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order.');
    }
    const history = await getOrderHistory(order.id);
    res.json({ order_id: order.id, history });
  }
);

// GET /api/orders/:id/track — SSE stream (supports Authorization header AND ?token=<jwt>)
router.get(
  '/:id/track',
  requireAuth,
  validateParams(orderIdParamsSchema),
  async (req, res) => {
    const order = await getOrderById(req.validatedParams.id);
    if (!(await canUserAccessOrder(req.user, order))) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order.');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        event: 'snapshot',
        order_id: order.id,
        timestamp: new Date().toISOString(),
        data: {
          status: order.status,
          dispatch_status: order.dispatch_status,
          rider_id: order.rider_id,
          eta_minutes: order.eta_minutes,
        },
      })}\n\n`
    );

    const removeClient = addSseClient(order.id, res);
    req.on('close', () => {
      removeClient();
    });
  }
);

export default router;
