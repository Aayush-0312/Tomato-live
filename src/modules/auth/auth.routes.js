import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError } from '../../middleware/error.js';
import { validateBody } from '../../middleware/validate.js';
import { requireAuth, signToken } from '../../middleware/auth.js';
import { authLimiter } from '../../middleware/rateLimit.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email().max(255),
  name: z.string().min(1).max(120),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  phone: z.string().min(5).max(30).optional(),
  vehicleType: z.enum(['bike', 'scooter', 'bicycle', 'car']).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
});

router.post('/register', authLimiter, validateBody(registerSchema), async (req, res) => {
  const { email, name, password, role, phone, vehicleType, capacity } = req.validatedBody;
  const normalizedEmail = email.toLowerCase().trim();

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [
    normalizedEmail,
  ]);
  if (existing.rows.length > 0) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
  }

  const userId = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);

  const user = await withTransaction(async (client) => {
    const userRes = await client.query(
      `INSERT INTO users (id, email, name, password_hash, role, phone)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, name, role, phone, created_at`,
      [userId, normalizedEmail, name.trim(), passwordHash, role, phone || null]
    );

    if (role === 'rider') {
      await client.query(
        `INSERT INTO riders (id, user_id, vehicle_type, capacity, active_orders)
         VALUES ($1, $1, $2, $3, 0)`,
        [userId, vehicleType || 'bike', capacity || env.DEFAULT_RIDER_CAPACITY]
      );
    }

    return userRes.rows[0];
  });

  const token = signToken(user);
  res.status(201).json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      phone: user.phone,
      createdAt: user.created_at,
    },
  });
});

router.post('/login', authLimiter, validateBody(loginSchema), async (req, res) => {
  const { email, password } = req.validatedBody;
  const normalizedEmail = email.toLowerCase().trim();

  const userRes = await pool.query(
    `SELECT id, email, name, role, phone, password_hash, created_at
     FROM users WHERE email = $1`,
    [normalizedEmail]
  );

  if (userRes.rows.length === 0) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  const user = userRes.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  const token = signToken(user);
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      phone: user.phone,
      createdAt: user.created_at,
    },
  });
});

router.get('/me', requireAuth, async (req, res) => {
  const userRes = await pool.query(
    `SELECT id, email, name, role, phone, created_at
     FROM users WHERE id = $1`,
    [req.user.id]
  );
  if (userRes.rows.length === 0) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');
  }
  const user = userRes.rows[0];
  res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      phone: user.phone,
      createdAt: user.created_at,
    },
  });
});

export default router;
