// HTTP client contract (2026-12-19 frontend cycle): the client promises
// "always ApiError" and a timeout, but JSON body reads escaped both (raw
// SyntaxError on a non-JSON 200, timeout clock stopped at the headers so a
// slow-drip body hung forever), and uploads had no timeout at all, skipped
// the session-expiry path on 401 and sent no device header. Malformed
// error bodies could also put a non-string message/code into the UI.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpClient } from '../src/services/http/client.js';
import { ApiError, errorFromResponse, toApiError } from '../src/services/http/errors.js';

globalThis.window = { location: { origin: 'https://hackwithai.xyz' } };
globalThis.localStorage = {
  getItem: () => 'a'.repeat(32),
  setItem: () => {},
};

const makeClient = (overrides = {}) => createHttpClient({
  baseUrl: 'https://api.example',
  getToken: () => 'tok',
  timeoutMs: 5_000,
  ...overrides,
});

const jsonResponse = (body, status = 200) => new Response(
  typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { 'Content-Type': 'application/json' } },
);

test('json: valid, empty and 204 bodies resolve; non-JSON 200 is an ApiError, not a SyntaxError', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const http = makeClient();

  globalThis.fetch = async () => jsonResponse({ ok: true });
  assert.deepEqual(await http.get('/goals'), { ok: true });

  globalThis.fetch = async () => new Response('', { status: 200 });
  assert.equal(await http.get('/goals'), null);

  globalThis.fetch = async () => new Response(null, { status: 204 });
  assert.equal(await http.delete('/goals/1'), null);

  // Captive portal / proxy HTML where JSON was expected.
  globalThis.fetch = async () => new Response('<html>login</html>', { status: 200 });
  await assert.rejects(http.get('/goals'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, 'unknown');
    assert.equal(error.status, 200);
    return true;
  });
});

test('json: the timeout clock covers the body, not just the headers', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const http = makeClient({ timeoutMs: 30 });

  globalThis.fetch = async (url, options) => ({
    ok: true,
    status: 200,
    // Headers arrived; the body then hangs until the signal aborts it.
    text: () => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
  });
  await assert.rejects(http.get('/goals'), (error) => error instanceof ApiError && error.code === 'timeout');
});

test('blob: a body that drops mid-download is an ApiError, not a raw TypeError', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const http = makeClient();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    blob: async () => { throw new TypeError('network error'); },
  });
  await assert.rejects(http.download('/admin/export.csv'), (error) => error instanceof ApiError && error.code === 'network');
});

test('error bodies: non-string code/message can never reach the UI', async () => {
  const weird = await errorFromResponse(jsonResponse(
    { error: { code: 42, message: { nested: 'x' } } },
    400,
  ));
  assert.equal(weird.code, 'validation');
  assert.equal(typeof weird.message, 'string');

  const direct = new ApiError({ code: { bad: true }, message: ['x'], status: '500' });
  assert.equal(direct.code, 'unknown');
  assert.equal(typeof direct.message, 'string');
  assert.equal(direct.status, 0);
});

// --- uploads (XHR) -------------------------------------------------------

class FakeXhr {
  static instances = [];

  constructor() {
    this.headers = {};
    this.upload = {};
    this.sent = false;
    this.aborted = false;
    FakeXhr.instances.push(this);
  }

  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(name, value) { this.headers[name] = value; }
  send() { this.sent = true; }
  abort() { this.aborted = true; this.onabort?.(); }
  respond(status, body) {
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.onload?.();
  }
}

test('upload: device header sent, 401 takes the session-expiry path', async (t) => {
  const realXhr = globalThis.XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = realXhr; });
  globalThis.XMLHttpRequest = FakeXhr;
  FakeXhr.instances = [];

  let unauthorized = 0;
  const http = makeClient({ onUnauthorized: () => { unauthorized += 1; } });
  const pending = http.upload('/files', new FormData());
  const xhr = FakeXhr.instances[0];
  assert.equal(xhr.headers.Authorization, 'Bearer tok');
  assert.equal(xhr.headers['X-B0SS-Device'], 'a'.repeat(32));
  xhr.respond(401, { error: { code: 'unauthorized', message: 'Session expired' } });
  await assert.rejects(pending, (error) => error instanceof ApiError && error.code === 'unauthorized');
  assert.equal(unauthorized, 1);
});

test('upload: already-aborted signal never sends; hung upload times out; progress keeps it alive', async (t) => {
  const realXhr = globalThis.XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = realXhr; });
  globalThis.XMLHttpRequest = FakeXhr;
  FakeXhr.instances = [];

  const http = makeClient({ uploadStallMs: 40 });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    http.upload('/files', new FormData(), { signal: controller.signal }),
    (error) => error instanceof ApiError && error.code === 'aborted',
  );
  assert.equal(FakeXhr.instances.length, 0, 'nothing was sent');

  // Hung: no progress at all -> stall timeout, not an endless spinner.
  const hung = http.upload('/files', new FormData());
  await assert.rejects(hung, (error) => error instanceof ApiError && error.code === 'timeout');
  assert.equal(FakeXhr.instances[0].aborted, true);

  // Slow but progressing: progress restarts the stall clock, then it lands.
  const slow = http.upload('/files', new FormData());
  const xhr = FakeXhr.instances[1];
  const ticker = setInterval(() => xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 }), 15);
  await new Promise((resolve) => setTimeout(resolve, 90));
  clearInterval(ticker);
  xhr.respond(200, { id: 'file_1' });
  assert.deepEqual(await slow, { id: 'file_1' });
});

test('keepalive is passed to fetch only when asked (pagehide settings save)', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push(options);
    return jsonResponse({ ok: true });
  };
  const http = makeClient();
  await http.patch('/settings', { theme: 'dark' }, { keepalive: true });
  await http.patch('/settings', { theme: 'light' });
  assert.equal(seen[0].keepalive, true, 'pagehide save outlives the page');
  assert.equal('keepalive' in seen[1], false, 'ordinary calls do not spend the keepalive quota');
});

test('toApiError keeps a coded transport error code (stream timeout/oversize)', () => {
  const idle = Object.assign(new Error('Event stream went silent'), { code: 'timeout' });
  assert.equal(toApiError(idle).code, 'timeout');
  const oversize = Object.assign(new Error('too big'), { code: 'stream_event_too_large' });
  assert.equal(toApiError(oversize).code, 'stream_event_too_large');
  assert.equal(toApiError(new Error('plain')).code, 'unknown');
  assert.equal(toApiError(Object.assign(new Error('x'), { code: 42 })).code, 'unknown');
});
