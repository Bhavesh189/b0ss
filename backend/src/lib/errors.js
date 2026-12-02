/**
 * Error types and helpers.
 *
 * Every non-2xx answer uses one body shape: { error: { code, message, details } }.
 * The frontend branches on `code`, so services throw AppError with a code from
 * the API contract and the central error handler turns it into JSON.
 */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }
}

export const errors = {
  validation: (message, details) => new AppError(400, 'validation', message, details),
  // 401 means one thing only: the B0SS session is missing/invalid/expired. The client logs out on it.
  unauthorized: (message = 'Please sign in again') => new AppError(401, 'unauthorized', message),
  forbidden: (message = 'You are not allowed to do that') => new AppError(403, 'forbidden', message),
  wrongPassword: () => new AppError(403, 'wrong_password', 'Your current password is not correct'),
  notFound: (what = 'That') => new AppError(404, 'not_found', `${what} was not found`),
  conflict: (message, code = 'conflict') => new AppError(409, code, message),
  fileTooLarge: (message = 'That file is too large') => new AppError(413, 'file_too_large', message),
  // A bug bounty platform rejected the token. Never 401 (that would log the user out of B0SS).
  platformUnauthorized: (platform) =>
    new AppError(422, 'platform_unauthorized', `${platform} did not accept these credentials`),
  platformUnreachable: (platform) =>
    new AppError(502, 'platform_unreachable', `${platform} could not be reached right now`),
  aiNotConfigured: () =>
    new AppError(503, 'ai_not_configured', 'The AI model is not connected yet. Add an AI provider to the server to enable replies.'),
  ttsUnavailable: () => new AppError(503, 'tts_unavailable', 'Text-to-speech is not configured on this server'),
  budgetExceeded: (message, details = {}) => new AppError(402, 'budget_exceeded', message, details),
  paymentsUnavailable: () => new AppError(503, 'payments_unavailable', 'Payments are not set up yet'),
  rateLimited: (retryAfterSeconds) =>
    Object.assign(new AppError(429, 'rate_limited', 'Too many requests. Please slow down.'), { retryAfterSeconds }),
  server: (message = 'Something went wrong on our side') => new AppError(500, 'server', message),
};

/** Wraps an async Express handler so rejected promises reach the error handler. */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
