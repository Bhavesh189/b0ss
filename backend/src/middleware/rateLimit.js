/**
 * Rate limiting.
 *
 * Limits are per user when signed in (so people behind one NAT don't block each
 * other) and per IP otherwise. Sensitive routes (login, signup, password, TTS,
 * platform connect) get tighter buckets. Answers follow the error contract and
 * include Retry-After.
 */
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { config } from '../config/env.js';

function keyFor(req) {
  return req.userId ? `u:${req.userId}` : `ip:${ipKeyGenerator(req.ip)}`;
}

export function limiter({ windowMs = 60_000, max = 120, name = 'default' } = {}) {
  return rateLimit({
    windowMs,
    limit: config.isTest ? max * 100 : max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${name}:${keyFor(req)}`,
    handler: (req, res, _next, options) => {
      const retryAfter = Math.ceil(options.windowMs / 1000);
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ error: { code: 'rate_limited', message: 'Too many requests. Please slow down.' } });
    },
  });
}

export const limits = {
  global: () => limiter({ name: 'global', windowMs: 60_000, max: 600 }),
  auth: () => limiter({ name: 'auth', windowMs: 15 * 60_000, max: 20 }),
  sensitive: () => limiter({ name: 'sensitive', windowMs: 15 * 60_000, max: 30 }),
  messages: () => limiter({ name: 'messages', windowMs: 60_000, max: 30 }),
  tts: () => limiter({ name: 'tts', windowMs: 60_000, max: 30 }),
  uploads: () => limiter({ name: 'uploads', windowMs: 60_000, max: 30 }),
};
