/**
 * Structured logger.
 *
 * pino writes one JSON line per event, which every log platform understands.
 * The redact list is a safety net: secrets must never be logged on purpose,
 * but if a request object slips into a log call these paths are masked.
 */
import pino from 'pino';
import { config } from '../config/env.js';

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
});
