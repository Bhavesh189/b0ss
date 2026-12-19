/**
 * Cron cycle 2026-12-19 (backend): the OAuth token exchange was the one
 * outbound fetch with no timeout and an unbounded res.json() — a slow or
 * hostile provider could hang the public callback or balloon memory on
 * the 1 GB VM, and provider fields (token/account/expires_in) were
 * stored unvalidated. Now: 15 s abort signal, 64 KB bounded read, sane
 * field shapes only, unknown connector fails cleanly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

process.env.GOOGLE_CLIENT_ID = 'test-client';
const t = await setup();
const { signup } = t;
const integrations = await import('../src/services/integrations.js');
const { OAuthState, OAuthPending } = await import('../src/db/models/secrets.js');
const { decryptJson } = await import('../src/lib/crypto.js');

test.after(() => t.teardown());

let seq = 0;
async function seedState(userId, connectorId = 'google_drive') {
  seq += 1;
  const state = `state-bounds-${seq}`;
  await OAuthState.create({
    state, userId, connectorId,
    redirectUri: 'http://localhost:5173/settings/connectors',
    expiresAt: new Date(Date.now() + 60000),
  });
  return state;
}

const jsonReply = (obj) => new Response(JSON.stringify(obj), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

test('oauth token: abort signal is passed and a sane reply parks pending', async () => {
  const u = await signup('OAuth Bounds Ok');
  let seenSignal = null;
  integrations.setOAuthFetch(async (url, opts) => {
    seenSignal = opts.signal;
    return jsonReply({ access_token: 'tok-123', refresh_token: 'ref-456', account: 'a@example.com', expires_in: 3600 });
  });
  try {
    const state = await seedState(u.user.id);
    const out = await integrations.handleOAuthCallback('google_drive', { code: 'code-1', state });
    assert.ok(seenSignal instanceof AbortSignal, 'token fetch carries a timeout signal');
    assert.match(out, /status=pending/);
    const parked = await OAuthPending.findOne({ userId: u.user.id }).lean();
    assert.ok(parked);
    assert.deepEqual(decryptJson(parked), { accessToken: 'tok-123', refreshToken: 'ref-456' });
    assert.equal(parked.account, 'a@example.com');
    assert.ok(parked.tokenExpiresAt > new Date());
  } finally {
    integrations.setOAuthFetch(null);
  }
});

test('oauth token: oversized provider body is refused, nothing parked', async () => {
  const u = await signup('OAuth Bounds Big');
  integrations.setOAuthFetch(async () => jsonReply({ access_token: 'x'.repeat(200 * 1024) }));
  try {
    const state = await seedState(u.user.id);
    const out = await integrations.handleOAuthCallback('google_drive', { code: 'code-2', state });
    assert.match(out, /status=error/);
    assert.equal(await OAuthPending.countDocuments({ userId: u.user.id }), 0);
  } finally {
    integrations.setOAuthFetch(null);
  }
});

test('oauth token: hostile field shapes never reach the DB', async () => {
  const u = await signup('OAuth Bounds Hostile');
  // Non-string access token: refused outright.
  integrations.setOAuthFetch(async () => jsonReply({ access_token: 12345 }));
  try {
    let state = await seedState(u.user.id);
    let out = await integrations.handleOAuthCallback('google_drive', { code: 'c', state });
    assert.match(out, /status=error/);
    // Valid token, garbage account/expiry/refresh: parked with nulls.
    integrations.setOAuthFetch(async () => jsonReply({
      access_token: 'tok-ok', refresh_token: 'y'.repeat(9000),
      account: { evil: true }, expires_in: 'not-a-number',
    }));
    state = await seedState(u.user.id);
    out = await integrations.handleOAuthCallback('google_drive', { code: 'c', state });
    assert.match(out, /status=pending/);
    const parked = await OAuthPending.findOne({ userId: u.user.id }).lean();
    assert.equal(parked.account, null);
    assert.equal(parked.tokenExpiresAt, null);
    assert.deepEqual(decryptJson(parked), { accessToken: 'tok-ok', refreshToken: null });
  } finally {
    integrations.setOAuthFetch(null);
  }
});

test('oauth token: unknown connector with a saved state fails cleanly', async () => {
  const u = await signup('OAuth Bounds Unknown');
  const state = await seedState(u.user.id, 'nope_connector');
  const out = await integrations.handleOAuthCallback('nope_connector', { code: 'c', state });
  assert.match(out, /status=error/);
});
