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
    logMethod(args, method) {
      return method.apply(this, args.map((a) => (typeof a === 'string' ? redactSecrets(a) : a)));
    },
  },
});
