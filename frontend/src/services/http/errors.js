/*
  One error type for everything that can go wrong talking to the backend.
  `code` is stable and safe to branch on: network, timeout, aborted,
  unauthorized, forbidden, not_found, validation, rate_limited, server, unknown.
*/
export class ApiError extends Error {
  constructor({ message, code = 'unknown', status = 0, details = null } = {}) {
    // code/message are rendered and branched on all over the UI, so they
    // are always plain strings here — a malformed error body (object
    // message, numeric code) must not crash a screen that shows it.
    const safeCode = typeof code === 'string' && code ? code : 'unknown';
    super(typeof message === 'string' && message ? message : safeCode);
    this.name = 'ApiError';
    this.code = safeCode;
    this.status = Number.isFinite(status) ? status : 0;
    this.details = details;
  }

  get isAbort() {
    return this.code === 'aborted';
  }
}

const codeByStatus = {
  400: 'validation',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'validation',
  429: 'rate_limited',
};

export function codeForStatus(status) {
  if (codeByStatus[status]) return codeByStatus[status];
  return status >= 500 ? 'server' : 'unknown';
}

// Backend errors are expected as { error: { code, message, details } }
export async function errorFromResponse(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON; fall back to the status code
  }
  const raw = body?.error ?? body ?? {};
  const payload = raw && typeof raw === 'object' ? raw : {};
  return new ApiError({
    status: response.status,
    code: typeof payload.code === 'string' && payload.code ? payload.code : codeForStatus(response.status),
    message: typeof payload.message === 'string' && payload.message ? payload.message : response.statusText,
    details: payload.details ?? null,
  });
}

export function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error?.name === 'AbortError') return new ApiError({ code: 'aborted', message: 'Request cancelled' });
  // Keep a coded transport error's code (stream idle 'timeout', oversized
  // event): flattening it to 'unknown' hid the one thing the UI branches
  // on. errorMessage() already gates unknown codes to generic copy.
  const code = typeof error?.code === 'string' && error.code ? error.code : 'unknown';
  return new ApiError({ code, message: error?.message });
}
