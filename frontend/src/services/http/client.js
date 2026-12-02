import { ApiError, codeForStatus, errorFromResponse, toApiError } from './errors';
import { readEventStream } from './sse';
import { getDeviceId } from './deviceId';

/*
  The single HTTP client for the real backend.

    const http = createHttpClient({ baseUrl, getToken, timeoutMs });
    await http.get('/goals', { query: { limit: 20 } });
    await http.post('/goals', { title: 'Run a 10K' });
    await http.stream('/chats/42/messages', { body, onEvent, signal });

  - adds the Authorization header from getToken()
  - times out after timeoutMs (streams only time out until the first byte)
  - always throws ApiError, never a raw fetch error
*/
export function createHttpClient({ baseUrl, getToken, timeoutMs, onUnauthorized }) {
  async function send(path, { method = 'GET', body, query, signal, headers = {}, accept } = {}) {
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
      });
    } catch (error) {
      cancelTimeout();
      if (didTimeOut()) throw new ApiError({ code: 'timeout', message: 'Request timed out' });
      if (error?.name === 'AbortError') throw toApiError(error);
      throw new ApiError({ code: 'network', message: error?.message });
    }
    cancelTimeout();

    if (!response.ok) {
      const error = await errorFromResponse(response);
      if (error.code === 'unauthorized') onUnauthorized?.(error);
      throw error;
    }
    return response;
  }

  async function json(path, options) {
    const response = await send(path, options);
    if (response.status === 204) return null;
    return response.json();
  }

  return {
    get: (path, options) => json(path, { ...options, method: 'GET' }),
    post: (path, body, options) => json(path, { ...options, method: 'POST', body }),
    patch: (path, body, options) => json(path, { ...options, method: 'PATCH', body }),
    put: (path, body, options) => json(path, { ...options, method: 'PUT', body }),
    delete: (path, options) => json(path, { ...options, method: 'DELETE' }),

    // POST that answers with binary data (e.g. audio from /tts) -> Blob
    async blob(path, body, { signal, accept = '*/*' } = {}) {
      const response = await send(path, { method: 'POST', body, signal, accept });
      return response.blob();
    },

    // GET that answers with a file (e.g. a CSV export) -> Blob
    async download(path, { query, signal, accept = '*/*' } = {}) {
      const response = await send(path, { method: 'GET', query, signal, accept });
      return response.blob();
    },

    // Request that answers with text/event-stream (POST to start work, GET to replay / follow it)
    async stream(path, { method = 'POST', body, query, signal, onEvent }) {
      const response = await send(path, { method, body, query, signal, accept: 'text/event-stream' });
      try {
        await readEventStream(response, onEvent);
      } catch (error) {
        throw toApiError(error);
      }
    },

    // Multipart upload with progress. fetch can't report upload progress, so this uses XHR.
    upload(path, formData, { onProgress, signal } = {}) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', buildUrl(baseUrl, path));
        const token = getToken?.();
        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress?.(event.loaded / event.total);
        };
        xhr.onload = () => {
          const body = safeJson(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
          const payload = body?.error ?? {};
          reject(new ApiError({ status: xhr.status, code: payload.code || codeForStatus(xhr.status), message: payload.message }));
        };
        xhr.onerror = () => reject(new ApiError({ code: 'network', message: 'Upload failed' }));
        xhr.onabort = () => reject(new ApiError({ code: 'aborted', message: 'Upload cancelled' }));
        signal?.addEventListener('abort', () => xhr.abort(), { once: true });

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
