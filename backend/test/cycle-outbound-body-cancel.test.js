/**
 * Cron cycle 2026-12-19 (backend): the last outbound paths that never
 * cancelled a response body — fx refresh (error + declared-oversize),
 * OAuth token reply (declared-oversize), avatar image provider (error +
 * declared-oversize), mailer (success + error), server-health AI probe,
 * and tool-install registry/download (error + declared-oversize). An
 * unread body holds its socket until timeout/GC on the 1 GB VM, and the
 * hand-rolled bounded readers in fx/integrations/avatarChange duplicated
 * lib/boundedBody without its cancel-on-oversize. Now every one of these
 * bodies is cancelled, and the hand-rolled readers use the shared helper.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { signup } = t;
const { reloadConfig } = await import('../src/config/env.js');
const fx = await import('../src/services/fx.js');
const integrations = await import('../src/services/integrations.js');
const { OAuthState } = await import('../src/db/models/secrets.js');
const mailer = await import('../src/services/mailer.js');
const { serverHealth } = await import('../src/services/serverHealth.js');
const avatar = await import('../src/services/avatarChange.js');
const { resolvePackage } = await import('../src/services/installTool.js');

test.after(() => t.teardown());

/** A response whose body never ends; only a cancel closes it. */
function tracked({ status = 200, headers = {}, chunk = 'x'.repeat(1024) } = {}) {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(chunk)); },
    cancel() { cancelled = true; },
  });
  return { res: new Response(stream, { status, headers }), wasCancelled: () => cancelled };
}

const settle = () => new Promise((r) => setTimeout(r, 300));

test('fx: error and declared-oversize bodies are cancelled', async () => {
  const err = tracked({ status: 500 });
  fx.setFxFetch(async () => err.res);
  try {
    fx.fxRates();
    await settle();
    assert.equal(err.wasCancelled(), true, 'fx error body cancelled');
    assert.equal(fx.fxRates().source, 'approximate');
  } finally { fx.setFxFetch(null); }

  const big = tracked({ headers: { 'Content-Type': 'application/json', 'Content-Length': String(10 * 1024 * 1024) } });
  fx.setFxFetch(async () => big.res);
  try {
    fx.fxRates();
    await settle();
    assert.equal(big.wasCancelled(), true, 'fx declared-oversize body cancelled unread');
    assert.equal(fx.fxRates().source, 'approximate');
  } finally { fx.setFxFetch(null); }
});

test('oauth token: declared-oversize body is cancelled, nothing parked', async () => {
  const u = await signup('OAuth Cancel');
  await OAuthState.create({
    state: 'state-cancel-1', userId: u.user.id, connectorId: 'google_drive',
    redirectUri: 'http://localhost:5173/settings/connectors',
    expiresAt: new Date(Date.now() + 60000),
  });
  const big = tracked({ headers: { 'Content-Type': 'application/json', 'Content-Length': String(10 * 1024 * 1024) } });
  integrations.setOAuthFetch(async () => big.res);
  try {
    const out = await integrations.handleOAuthCallback('google_drive', { code: 'c', state: 'state-cancel-1' });
    assert.match(out, /status=error/);
    assert.equal(big.wasCancelled(), true, 'oauth declared-oversize body cancelled unread');
  } finally { integrations.setOAuthFetch(null); }
});

test('mailer: success and error bodies are cancelled', async () => {
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'b0ss@example.com';
  reloadConfig();
  const realFetch = globalThis.fetch;
  try {
    const ok = tracked({ status: 200, chunk: '{"id":"1"}' });
    globalThis.fetch = async () => ok.res;
    assert.deepEqual(await mailer.sendEmail({ to: 'a@example.com', subject: 'hi', text: 'body' }), { sent: true });
    assert.equal(ok.wasCancelled(), true, 'mailer success body cancelled (never read)');

    const err = tracked({ status: 500 });
    globalThis.fetch = async () => err.res;
    await assert.rejects(mailer.sendEmail({ to: 'a@example.com', subject: 'hi', text: 'body' }), /500/);
    assert.equal(err.wasCancelled(), true, 'mailer error body cancelled');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
    reloadConfig();
  }
});

test('server health: AI probe body is cancelled', async () => {
  const realFetch = globalThis.fetch;
  const probe = tracked({ status: 200, chunk: '{"data":[]}' });
  globalThis.fetch = async () => probe.res;
  try {
    const health = await serverHealth();
    assert.equal(health.ai.state, 'reachable');
    assert.equal(probe.wasCancelled(), true, 'health probe body cancelled (never read)');
  } finally { globalThis.fetch = realFetch; }
});

test('avatar provider: error and declared-oversize bodies are cancelled', async () => {
  const u = await signup('Avatar Cancel');
  process.env.IMAGE_GEN_PROVIDER = 'openai-compatible';
  process.env.IMAGE_GEN_BASE_URL = 'http://127.0.0.1:9/v1';
  process.env.IMAGE_GEN_API_KEY = 'test-key';
  process.env.IMAGE_GEN_MODEL = 'fake-image-1';
  process.env.IMAGE_GEN_TOKEN_COST = '1000';
  reloadConfig();
  const realFetch = globalThis.fetch;
  try {
    const err = tracked({ status: 502 });
    globalThis.fetch = async () => err.res;
    await assert.rejects(
      avatar.createAvatarOptionsFromDescription(u.user.id, 'a golden robot'),
      (e) => e.code === 'image_gen_failed',
    );
    assert.equal(err.wasCancelled(), true, 'avatar provider error body cancelled');

    const big = tracked({ headers: { 'Content-Type': 'application/json', 'Content-Length': String(100 * 1024 * 1024) } });
    globalThis.fetch = async () => big.res;
    await assert.rejects(
      avatar.createAvatarOptionsFromDescription(u.user.id, 'a golden robot'),
      (e) => e.code === 'image_gen_failed',
    );
    assert.equal(big.wasCancelled(), true, 'avatar declared-oversize body cancelled unread');
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ['IMAGE_GEN_PROVIDER', 'IMAGE_GEN_BASE_URL', 'IMAGE_GEN_API_KEY', 'IMAGE_GEN_MODEL', 'IMAGE_GEN_TOKEN_COST']) delete process.env[k];
    reloadConfig();
  }
});

test('install registry: error and declared-oversize bodies are cancelled', async () => {
  const err = tracked({ status: 500 });
  await assert.rejects(resolvePackage('npm:fake-pkg@1.0.0', async () => err.res), /HTTP 500/);
  assert.equal(err.wasCancelled(), true, 'registry error body cancelled');

  const big = tracked({ headers: { 'Content-Type': 'application/json', 'Content-Length': String(100 * 1024 * 1024) } });
  await assert.rejects(resolvePackage('npm:fake-pkg@1.0.0', async () => big.res), /over the .* cap/);
  assert.equal(big.wasCancelled(), true, 'registry declared-oversize body cancelled unread');
});
