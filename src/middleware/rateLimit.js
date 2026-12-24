import { rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';

function isEvalRoute(req) {
  const url = req.originalUrl || req.url || '';
  return url.startsWith('/api/eval');
}

function createLimiter({ windowMs, max, code, message, extraSkip }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      if (env.isTest || env.disableRateLimit) return true;
      if (isEvalRoute(req)) return true;
      return extraSkip ? extraSkip(req) : false;
    },
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code,
          message,
          details: null,
        },
      });
    },
  });
}

// General API limiter: generous enough that 100-rider / 300-order simulation never hits 429
export const apiLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 10000,
  code: 'RATE_LIMITED',
  message: 'Too many requests. Please slow down and retry shortly.',
});

// Tighter limiter on auth endpoints to deter credential stuffing
export const authLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 120,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many authentication attempts. Please try again in a minute.',
});

// Limiter on AI support endpoint to protect free-tier Gemini quota
export const supportLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 60,
  code: 'SUPPORT_RATE_LIMITED',
  message: 'Too many support questions. Please wait a moment.',
});
