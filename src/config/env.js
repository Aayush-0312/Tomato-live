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

  // Optional Razorpay Test Mode credentials (keys missing -> 503 RAZORPAY_NOT_CONFIGURED on Razorpay routes)
  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(''),

  // Comma-separated allowed CORS origins (e.g. "http://localhost:5173,https://my-app.vercel.app")
  // Empty string falls back to http://localhost:5173
  CORS_ORIGINS: z
    .string()
    .optional()
    .default('http://localhost:5173')
    .transform((val) => (val && val.trim() ? val.trim() : 'http://localhost:5173')),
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

// Parse comma-separated CORS origins once; entries may be exact URLs or wildcards like https://*.vercel.app
export function parseCorsOrigins(rawOrigins = env.CORS_ORIGINS) {
  return String(rawOrigins || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Safely match Origin header against exact entries or explicit wildcard host patterns (never allows evil-vercel.app)
export function isOriginAllowed(origin, allowedPatterns = parseCorsOrigins(env.CORS_ORIGINS)) {
  if (!origin) return true; // allow curl, health checks, and server-to-server webhooks

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  for (const pattern of allowedPatterns) {
    if (pattern === '*') return true;
    if (pattern === origin) return true;

    const match = /^(https?:\/\/)?\*\.(.+)$/i.exec(pattern);
    if (!match) continue;

    const requiredProtocol = match[1]
      ? match[1].toLowerCase().replace('//', '')
      : null;
    const suffix = match[2].toLowerCase().replace(/\/+$/, '');
    if (requiredProtocol && parsedOrigin.protocol !== requiredProtocol) continue;
    if (parsedOrigin.hostname.toLowerCase().endsWith(`.${suffix}`)) {
      return true;
    }
  }

  return false;
}
