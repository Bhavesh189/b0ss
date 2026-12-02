/**
 * Controller tests with a fake docker runner: auth reject/accept, admin
 * allow-list, action allow-list, CORS, masking and rate limits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createController, controlSigningKey, createMasker, loadConfig, verifyControlToken } from '../src/controller.mjs';

const SECRET = 'x'.repeat(48);
const ADMIN = 'admin@example.com';
const ORIGIN = 'https://hackwithai.xyz';

function sign(claims, key = controlSigningKey(SECRET), header = { alg: 'HS256', typ: 'JWT' }) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${enc(header)}.${enc(claims)}`;
  return `${body}.${crypto.createHmac('sha256', key).update(body).digest('base64url')}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = (over = {}) => sign({ sub: 'u1', email: ADMIN, typ: 'control', iss: 'b0ss', aud: 'b0ss-control', iat: now(), exp: now() + 3600, ...over });

function fakeRunner() {
  const calls = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      if (args[0] === 'ps') return { code: 0, stdout: JSON.stringify([{ Service: 'api', State: 'running', Status: 'Up 5 minutes' }]), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    stream(args) {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null;
      child.kill = () => {};
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from('api-1  | hello AI_API_KEY=AIzaSyA1234567890abcdefghijklmn\n'));
        child.exitCode = 0;
        child.emit('close', 0);
      }, 10);
      return child;
    },
  };
}

async function start(envOver = {}) {
  const config = loadConfig({ JWT_SECRET: SECRET, ADMIN_EMAILS: ADMIN, AI_API_KEY: 'AIzaSyA1234567890abcdefghijklmn', ...envOver });
  const runner = fakeRunner();
  const { server } = createController({ config, runner, fetchHealth: async () => ({ ok: true, db: 'up', ai: 'configured' }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token, method = 'GET', origin = ORIGIN } = {}) =>
    fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) } });
  return { server, runner, call, close: () => new Promise((r) => server.close(r)) };
}

test('rejects missing, forged, expired, wrong-audience and non-admin tokens', async () => {
  const c = await start();
  const bad = [
    undefined,
    'garbage',
    good({ exp: now() - 10 }),
    good({ aud: 'something-else' }),
    good({ typ: 'access' }),
    good({ email: 'someone@example.com' }),
    sign({ sub: 'u1', email: ADMIN, typ: 'control', iss: 'b0ss', aud: 'b0ss-control', exp: now() + 60 }, SECRET), // plain JWT_SECRET, not derived key
    sign({ sub: 'u1', email: ADMIN, typ: 'control', iss: 'b0ss', aud: 'b0ss-control', exp: now() + 60 }, controlSigningKey(SECRET), { alg: 'none' }),
  ];
  for (const token of bad) {
    const res = await c.call('/v1/status', { token });
    assert.equal(res.status, 401, `token ${String(token).slice(0, 20)} should be refused`);
  }
  await c.close();
});

test('empty ADMIN_EMAILS denies everyone', async () => {
  const c = await start({ ADMIN_EMAILS: '' });
  assert.equal((await c.call('/v1/status', { token: good() })).status, 401);
  assert.equal(verifyControlToken(good(), loadConfig({ JWT_SECRET: SECRET, ADMIN_EMAILS: '' })), null);
  await c.close();
});

test('admin gets status; actions are allow-listed and use fixed docker args', async () => {
  const c = await start();
  const status = await c.call('/v1/status', { token: good() });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('access-control-allow-origin'), ORIGIN);
  const body = await status.json();
  assert.equal(body.state, 'on');
  assert.equal(body.api.health, 'ok');

  for (const evil of ['exec', 'rm', 'start;rm', 'START']) {
    const res = await c.call(`/v1/actions/${encodeURIComponent(evil)}`, { token: good(), method: 'POST' });
    assert.ok([400, 404].includes(res.status), `${evil} -> ${res.status}`);
  }
  const ok = await c.call('/v1/actions/stop', { token: good(), method: 'POST' });
  assert.equal(ok.status, 202);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(c.runner.calls.find((a) => a[0] === 'down'), ['down']);
  await c.close();
});

test('other origins are refused; preflight only for the website', async () => {
  const c = await start();
  assert.equal((await c.call('/v1/status', { token: good(), origin: 'https://evil.example' })).status, 403);
  const pre = await c.call('/v1/status', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  await c.close();
});

test('logs stream masks secrets and rejects unknown services', async () => {
  const c = await start();
  assert.equal((await c.call('/v1/logs?service=../../etc', { token: good() })).status, 400);
  const res = await c.call('/v1/logs?service=api&follow=0', { token: good() });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /hello/);
  assert.doesNotMatch(text, /AIzaSyA1234567890/);
  await c.close();
});

test('masker scrubs common secret shapes', () => {
  const mask = createMasker(['supersecretvalue123']);
  const out = mask('mongodb+srv://Bhavesh:p4ss@b0ss.x.net token=abcd1234 Bearer eyJhbGciOi.eyJzdWIi.sig12345678 supersecretvalue123');
  assert.doesNotMatch(out, /p4ss|abcd1234|supersecretvalue123/);
});

test('failed auth is rate limited', async () => {
  const c = await start();
  let last;
  for (let i = 0; i < 22; i++) last = await c.call('/v1/status', { token: 'nope' });
  assert.equal(last.status, 429);
  await c.close();
});
