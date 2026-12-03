/**
 * Structured logger.
 *
 * pino writes one JSON line per event, which every log platform understands.
 * The redact list is a safety net: secrets must never be logged on purpose,
 * but if a request object slips into a log call these paths are masked.
 */
import pino from 'pino';
import { config } from '../config/env.js';
import { redactDeep, redactSecrets } from './redact.js';

// Filled in by services/serverHealth.js (kept loose to avoid an import cycle).
let errorSink = null;
export function onErrorLine(fn) {
  errorSink = fn;
}
function rememberErrorLine(text) {
  try {
    errorSink?.(redactSecrets(text));
  } catch {
    // never let health bookkeeping break logging
  }
}

export const logger = pino({
  level: config.isTest ? 'silent' : config.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.password',
      '*.newPassword',
      '*.currentPassword',
      '*.token',
      '*.credentials',
      '*.apiKey',
      '*.secret',
      '*.values',
    ],
    censor: '[redacted]',
  },
  // Second net: mask key-like strings and the server's own secret values in
  // every log line (objects and the message text).
  formatters: {
    log: (obj) => redactDeep(obj),
  },
  hooks: {
    logMethod(args, method, level) {
      const clean = args.map((a) => (typeof a === 'string' ? redactSecrets(a) : a));
      // Admin -> Health shows the last few error lines (already redacted).
      if (level >= 50) {
        const text = clean.filter((a) => typeof a === 'string').join(' ') || clean[0]?.err || clean[0]?.msg || 'error';
        rememberErrorLine(String(text));
      }
      return method.apply(this, clean);
    },
  },
});
