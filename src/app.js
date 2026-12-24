import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { env, isOriginAllowed, parseCorsOrigins } from './config/env.js';
import { checkDatabase } from './db/pool.js';
import { checkRedis } from './redis/client.js';
import { dispatchQueue } from './queues/dispatch.queue.js';
import { getSubscriberStats } from './realtime/tracking.pubsub.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import authRoutes from './modules/auth/auth.routes.js';
import evalRoutes from './modules/eval/eval.routes.js';
import ordersRoutes from './modules/orders/orders.routes.js';
import paymentsRoutes, {
  handleLegacyPaymentWebhook,
  handleRazorpayWebhook,
} from './modules/payments/payments.routes.js';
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

  // CORS driven by comma-separated CORS_ORIGINS (default http://localhost:5173)
  app.use(
    cors({
      origin(origin, callback) {
        const allowedPatterns = parseCorsOrigins(env.CORS_ORIGINS);
        return callback(null, isOriginAllowed(origin, allowedPatterns));
      },
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature'],
    })
  );

  // IMPORTANT: Raw-body payment webhooks MUST be mounted BEFORE global express.json()
  app.post(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '2mb' }),
    handleLegacyPaymentWebhook
  );
  app.post(
    '/api/payments/razorpay/webhook',
    express.raw({ type: 'application/json', limit: '2mb' }),
    handleRazorpayWebhook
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
  app.use('/api/payments', paymentsRoutes);
  app.use('/api/riders', ridersRoutes);
  app.use('/api/support', supportRoutes);

  // Express 5-safe 404 & centralized error handler
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
