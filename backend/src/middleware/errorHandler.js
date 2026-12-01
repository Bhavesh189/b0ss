/**
 * Central error handler: everything ends up as { error: { code, message, details } }.
 * Unexpected errors are logged with a request id and answered generically, so
 * stack traces and internals never reach the client.
 */
import multer from 'multer';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { LIMITS } from '../config/limits.js';

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'not_found', message: `No route for ${req.method} ${req.path}` } });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  let appErr = err;

  if (err instanceof multer.MulterError) {
    appErr =
      err.code === 'LIMIT_FILE_SIZE'
        ? new AppError(413, 'file_too_large', `Files can be up to ${LIMITS.fileBytes / 1024 / 1024} MB`)
        : new AppError(400, 'validation', 'Upload could not be read', { field: err.field });
  } else if (err?.type === 'entity.too.large') {
    appErr = new AppError(413, 'file_too_large', 'Request body is too large');
  } else if (err?.type === 'entity.parse.failed') {
    appErr = new AppError(400, 'validation', 'Request body is not valid JSON');
  } else if (err?.name === 'CastError') {
    appErr = new AppError(404, 'not_found', 'That item was not found');
  } else if (err?.code === 11000) {
    appErr = new AppError(409, 'conflict', 'That already exists');
  }

  if (!(appErr instanceof AppError)) {
    logger.error({ err, reqId: req.id, path: req.path }, 'Unhandled error');
    appErr = new AppError(500, 'server', 'Something went wrong on our side');
  } else if (appErr.status >= 500) {
    logger.warn({ code: appErr.code, reqId: req.id, path: req.path }, appErr.message);
  }

  if (appErr.retryAfterSeconds) res.set('Retry-After', String(appErr.retryAfterSeconds));
  if (res.headersSent) {
    // Streaming responses report errors as SSE events themselves; just close.
    res.end();
    return;
  }
  res.status(appErr.status).json(appErr.toJSON());
}
