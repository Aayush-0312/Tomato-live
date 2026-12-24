import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://tomato:tomato@localhost:5432/tomato_live'),

  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z
    .string()
    .min(8)
    .default('dev-tomato-live-jwt-secret-change-me'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),

  PAYMENT_WEBHOOK_SECRET: z
    .string()
    .min(8)
    .default('whsec_aiopen_r2_test'),

  // Only gate for POST /api/eval/actors (must be 'true' to enable)
  ENABLE_EVAL_HOOKS: z
    .enum(['true', 'false'])
    .optional()
    .default('false'),

  // Safe defaults for offer timeout (30s) and overall dispatch cap (120s)
  OFFER_TIMEOUT_MS: z.coerce.number().int().min(200).max(300000).default(30000),
  DISPATCH_MAX_MS: z.coerce.number().int().min(500).max(900000).default(120000),
  RIDER_TTL_SECONDS: z.coerce.number().int().min(2).max(3600).default(60),
  RIDER_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).max(300000).default(15000),
  DEFAULT_RIDER_CAPACITY: z.coerce.number().int().min(1).max(10).default(2),

  // Optional Gemini AI config (M7 falls back to real DB tools with ai_fallback: true)
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),

  CORS_ORIGIN: z.string().default('*'),
  DISABLE_RATE_LIMIT: z
    .enum(['true', 'false'])
    .optional()
    .default('false'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProduction: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
  enableEvalHooks: parsed.data.ENABLE_EVAL_HOOKS === 'true',
  disableRateLimit: parsed.data.DISABLE_RATE_LIMIT === 'true',
};
