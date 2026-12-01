/*
  One error type for everything that can go wrong talking to the backend.
  `code` is stable and safe to branch on: network, timeout, aborted,
  unauthorized, forbidden, not_found, validation, rate_limited, server, unknown.
*/
export class ApiError extends Error {
  constructor({ message, code = 'unknown', status = 0, details = null }) {
    super(message || code);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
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
  const payload = body?.error ?? body ?? {};
  return new ApiError({
    status: response.status,
    code: payload.code || codeForStatus(response.status),
    message: payload.message || response.statusText,
    details: payload.details ?? null,
  });
}

export function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error?.name === 'AbortError') return new ApiError({ code: 'aborted', message: 'Request cancelled' });
  return new ApiError({ code: 'unknown', message: error?.message });
}
