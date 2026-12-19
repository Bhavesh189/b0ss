import { ApiError, codeForStatus, errorFromResponse, toApiError } from './errors.js';
import { readEventStream } from './sse.js';
import { getDeviceId } from './deviceId.js';

/*
  The single HTTP client for the real backend.

    const http = createHttpClient({ baseUrl, getToken, timeoutMs });
    await http.get('/goals', { query: { limit: 20 } });
    await http.post('/goals', { title: 'Run a 10K' });
    await http.stream('/chats/42/messages', { body, onEvent, signal });

  - adds the Authorization header from getToken()
  - times out after timeoutMs (JSON answers: headers + body; streams and
    file downloads: until the first byte, so a long stream or a large
    download on a slow connection is not cut off mid-body — streams then
    carry an idle clock instead, see sse.js; uploads: when
    no bytes move for uploadStallMs, so a slow-but-progressing upload
    still finishes but a hung one fails instead of spinning forever)
  - always throws ApiError, never a raw fetch/parse error
*/
export function createHttpClient({ baseUrl, getToken, timeoutMs, onUnauthorized, uploadStallMs = 60_000 }) {
  // Returns { response, finish, didTimeOut }: finish() stops the timeout
  // clock. With bodyTimeout the clock keeps running while the caller reads
  // the body (a slow-drip JSON body must not hang the request forever);
  // without it the clock stops at the headers.
  async function send(path, { method = 'GET', body, query, signal, headers = {}, accept, keepalive = false } = {}, { bodyTimeout = false } = {}) {
    const { signal: combinedSignal, cancelTimeout, didTimeOut } = withTimeout(signal, timeoutMs);
    const isFormData = body instanceof FormData;

    const token = getToken?.();
    const requestHeaders = {
      Accept: accept ?? 'application/json',
      ...(body !== undefined && !isFormData && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
      // Browser device id (random, hashed on the server): one free message per device.
      ...(token && { 'X-B0SS-Device': getDeviceId() }),
      ...headers,
    };

    let response;
    try {
      response = await fetch(buildUrl(baseUrl, path, query), {
        method,
        headers: requestHeaders,
        body: body === undefined || isFormData ? body : JSON.stringify(body),
        signal: combinedSignal,
        // Only set when asked: keepalive requests share a small browser
        // quota, so ordinary calls must not spend it.
        ...(keepalive && { keepalive: true }),
      });
    } catch (error) {
      cancelTimeout();
      if (didTimeOut()) throw new ApiError({ code: 'timeout', message: 'Request timed out' });
      if (error?.name === 'AbortError') throw toApiError(error);
      throw new ApiError({ code: 'network', message: error?.message });
    }

    if (!response.ok) {
      // The clock keeps running while the error body is read: headers
      // followed by a hung body must not hang the request either.
      let error;
      try {
        error = await errorFromResponse(response);
      } finally {
        cancelTimeout();
      }
      if (error.code === 'unauthorized') onUnauthorized?.(error);
      throw error;
    }
    if (!bodyTimeout) cancelTimeout();
    return { response, finish: cancelTimeout, didTimeOut };
  }

  // A body read that fails mid-way (connection dropped, caller aborted,
  // timeout clock fired) is still an ApiError, never a raw TypeError.
  function bodyError(error, didTimeOut) {
    if (didTimeOut?.()) return new ApiError({ code: 'timeout', message: 'Request timed out' });
    if (error?.name === 'AbortError') return toApiError(error);
    return new ApiError({ code: 'network', message: error?.message });
  }

  async function json(path, options) {
    const { response, finish, didTimeOut } = await send(path, options, { bodyTimeout: true });
    try {
      if (response.status === 204) return null;
      const text = await response.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        // A proxy or captive portal answered instead of the API. Say so in
        // the one error type instead of leaking a raw SyntaxError.
        throw new ApiError({ code: 'unknown', status: response.status, message: 'Unexpected response from server' });
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw bodyError(error, didTimeOut);
    } finally {
      finish();
    }
  }

  async function blobBody(path, options) {
    const { response } = await send(path, options);
    try {
      return await response.blob();
    } catch (error) {
      throw bodyError(error);
    }
  }

  return {
    get: (path, options) => json(path, { ...options, method: 'GET' }),
    post: (path, body, options) => json(path, { ...options, method: 'POST', body }),
    patch: (path, body, options) => json(path, { ...options, method: 'PATCH', body }),
    put: (path, body, options) => json(path, { ...options, method: 'PUT', body }),
    delete: (path, options) => json(path, { ...options, method: 'DELETE' }),

    // POST that answers with binary data (e.g. audio from /tts) -> Blob
    blob: (path, body, { signal, accept = '*/*' } = {}) => blobBody(path, { method: 'POST', body, signal, accept }),

    // GET that answers with a file (e.g. a CSV export) -> Blob
    download: (path, { query, signal, accept = '*/*' } = {}) => blobBody(path, { method: 'GET', query, signal, accept }),

    // Request that answers with text/event-stream (POST to start work, GET to replay / follow it)
    async stream(path, { method = 'POST', body, query, signal, onEvent }) {
      const { response } = await send(path, { method, body, query, signal, accept: 'text/event-stream' });
      try {
        await readEventStream(response, onEvent);
      } catch (error) {
        throw toApiError(error);
      }
    },

    // Multipart upload with progress. fetch can't report upload progress, so this uses XHR.
    upload(path, formData, { onProgress, signal } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new ApiError({ code: 'aborted', message: 'Upload cancelled' }));
          return;
        }
        const xhr = new XMLHttpRequest();
        xhr.open('POST', buildUrl(baseUrl, path));
        const token = getToken?.();
        if (token) {
          xhr.setRequestHeader('Authorization', `Bearer ${token}`);
          xhr.setRequestHeader('X-B0SS-Device', getDeviceId());
        }

        let settled = false;
        let stalled = false;
        let stallTimer = null;
        const onAbortSignal = () => xhr.abort();
        const settle = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(stallTimer);
          signal?.removeEventListener('abort', onAbortSignal);
          fn(value);
        };
        // No bytes moving for uploadStallMs = hung connection, not a slow
        // one: progress (either direction) restarts the clock.
        const armStallTimer = () => {
          clearTimeout(stallTimer);
          if (!(uploadStallMs > 0)) return;
          stallTimer = setTimeout(() => {
            stalled = true;
            xhr.abort();
          }, uploadStallMs);
        };

        xhr.upload.onprogress = (event) => {
          armStallTimer();
          if (event.lengthComputable) onProgress?.(event.loaded / event.total);
        };
        xhr.onprogress = armStallTimer;
        xhr.onload = () => {
          const body = safeJson(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) return settle(resolve, body);
          const raw = body?.error;
          const payload = raw && typeof raw === 'object' ? raw : {};
          const error = new ApiError({
            status: xhr.status,
            code: typeof payload.code === 'string' && payload.code ? payload.code : codeForStatus(xhr.status),
            message: typeof payload.message === 'string' && payload.message ? payload.message : undefined,
          });
          // Same session-expiry path as fetch: an upload must not leave the
          // UI signed in on a dead token.
          if (error.code === 'unauthorized') onUnauthorized?.(error);
          settle(reject, error);
        };
        xhr.onerror = () => settle(reject, new ApiError({ code: 'network', message: 'Upload failed' }));
        xhr.onabort = () => settle(reject, stalled
          ? new ApiError({ code: 'timeout', message: 'Upload timed out' })
          : new ApiError({ code: 'aborted', message: 'Upload cancelled' }));
        signal?.addEventListener('abort', onAbortSignal, { once: true });

        armStallTimer();
        xhr.send(formData);
      });
    },
  };
}

function buildUrl(baseUrl, path, query) {
  const url = new URL(baseUrl + path, window.location.origin);
  Object.entries(query ?? {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  });
  return url.toString();
}

// Combines the caller's AbortSignal with a timeout of our own
function withTimeout(outerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  return {
    signal: controller.signal,
    cancelTimeout: () => clearTimeout(timer),
    didTimeOut: () => timedOut,
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
