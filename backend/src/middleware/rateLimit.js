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

/**
 * Seconds until this bucket actually resets, for Retry-After.
 * express-rate-limit stamps req.rateLimit.resetTime; answering with the
 * full window instead told a user locked out of auth (15 min window) to
 * wait 900 s even when the bucket reset in 3 s. Falls back to the full
 * window when no reset time is known, and never exceeds it.
 */
export function retryAfterSecondsFor(req, windowMs, now = Date.now()) {
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  const reset = req?.rateLimit?.resetTime;
  const resetMs = reset instanceof Date ? reset.getTime() : Number(reset);
  if (!Number.isFinite(resetMs)) return windowSeconds;
  return Math.min(windowSeconds, Math.max(1, Math.ceil((resetMs - now) / 1000)));
}

export function limiter({ windowMs = 60_000, max = 120, name = 'default' } = {}) {
  return rateLimit({
    windowMs,
    limit: config.isTest ? max * 100 : max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${name}:${keyFor(req)}`,
    handler: (req, res, _next, options) => {
      const retryAfter = retryAfterSecondsFor(req, options.windowMs);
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
  // A data export reads every collection and writes a full bundle; a
  // handful per quarter hour is plenty for a human.
  exports: () => limiter({ name: 'exports', windowMs: 15 * 60_000, max: 5 }),
  // Public OAuth callback: mounted before the global limiter (browser
  // redirect), so it carries its own bucket — a human connects a
  // handful of connectors, not dozens per quarter hour.
  oauthCallback: () => limiter({ name: 'oauth-callback', windowMs: 15 * 60_000, max: 30 }),
};
