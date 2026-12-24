import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { checkDatabase } from './db/pool.js';
import { checkRedis } from './redis/client.js';
import { dispatchQueue } from './queues/dispatch.queue.js';
import { getSubscriberStats } from './realtime/tracking.pubsub.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import authRoutes from './modules/auth/auth.routes.js';
import evalRoutes from './modules/eval/eval.routes.js';
import ordersRoutes from './modules/orders/orders.routes.js';
import paymentsRoutes from './modules/payments/payments.routes.js';
import ridersRoutes from './modules/riders/riders.routes.js';
import supportRoutes from './modules/support/support.routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const openApiPath = path.join(__dirname, 'docs', 'openapi.json');
const openApiSpec = JSON.parse(fs.readFileSync(openApiPath, 'utf8'));

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Simple CORS middleware for browser / Swagger / live demo clients
  app.use(function corsMiddleware(req, res, next) {
    const allowedOrigin = env.CORS_ORIGIN;
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET,POST,PATCH,PUT,DELETE,OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Signature, Idempotency-Key'
    );
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  });

  // IMPORTANT: Raw-body payment webhook MUST be mounted BEFORE global express.json()
  app.use(
    '/api/payments',
    express.raw({ type: 'application/json', limit: '2mb' }),
    paymentsRoutes
  );

  // Global JSON parser for all remaining routes
  app.use(express.json({ limit: '1mb' }));

  // Basic request info route
  app.get('/', (req, res) => {
    res.json({
      service: 'Tomato Live Backend',
      version: '1.0.0',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
    });
  });

  // Health endpoint for Docker / Render / evaluators
  app.get('/health', async (req, res) => {
    let dbOk = false;
    let redisOk = false;
    let queueCounts = null;

    try {
      await checkDatabase();
      dbOk = true;
    } catch {
      dbOk = false;
    }

    try {
      const pong = await checkRedis();
      redisOk = pong === 'PONG';
    } catch {
      redisOk = false;
    }

    if (redisOk) {
      try {
        queueCounts = await dispatchQueue.getJobCounts(
          'waiting',
          'delayed',
          'active',
          'completed',
          'failed'
        );
      } catch {
        queueCounts = null;
      }
    }

    const healthy = dbOk && redisOk;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      uptimeSeconds: Math.floor(process.uptime()),
      dependencies: {
        postgres: dbOk ? 'up' : 'down',
        redis: redisOk ? 'up' : 'down',
      },
      realtime: getSubscriberStats(),
      dispatchQueue: queueCounts,
    });
  });

  // OpenAPI 3.0 spec & interactive Swagger UI
  app.get('/openapi.json', (req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // API routes
  app.use('/api', apiLimiter);
  app.use('/api/auth', authRoutes);
  app.use('/api/eval', evalRoutes);
  app.use('/api/orders', ordersRoutes);
  app.use('/api/riders', ridersRoutes);
  app.use('/api/support', supportRoutes);

  // Express 5-safe 404 & centralized error handler
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
