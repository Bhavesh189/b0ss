/**
 * Cron cycle 2026-12-19 (backend): the public OAuth callback sat outside
 * the global rate limiter and handed req.query straight to the DB query —
 * Express's query parser turns ?state[$gt]= into an object, so the state
 * lookup could match (and delete) someone else's pending connect state
 * without knowing it. Now: string-only bounded code/state/connectorId
 * checked before any DB touch, connector id encoded into the redirect,
 * and the route carries its own rate-limit bucket.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

process.env.GOOGLE_CLIENT_ID = 'test-client';
const t = await setup();
const { signup, request } = t;
const integrations = await import('../src/services/integrations.js');
const { OAuthState, OAuthPending } = await import('../src/db/models/secrets.js');

test.after(() => t.teardown());

async function seedState(userId, state) {
  await OAuthState.create({
    state, userId, connectorId: 'google_drive',
    redirectUri: 'http://localhost:5173/settings/connectors',
    expiresAt: new Date(Date.now() + 60000),
  });
}

test('oauth callback: operator-object state never matches a saved state', async () => {
  const u = await signup('OAuth Guard Inject');
  await seedState(u.user.id, 'state-guard-secret-1');
  let fetched = false;
  integrations.setOAuthFetch(async () => {
    fetched = true;
    return new Response(JSON.stringify({ access_token: 'tok-attacker' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  try {
    for (const state of [{ $gt: '' }, { $ne: null }, ['state-guard-secret-1'], 42, null, undefined]) {
      const out = await integrations.handleOAuthCallback('google_drive', { code: 'attacker-code', state });
      assert.match(out, /status=error/, `state ${JSON.stringify(state)} must fail`);
    }
    assert.equal(fetched, false, 'token endpoint never called for junk state');
    assert.ok(await OAuthState.findOne({ state: 'state-guard-secret-1' }), 'saved state untouched');
    assert.equal(await OAuthPending.countDocuments({ userId: u.user.id }), 0);
  } finally {
    integrations.setOAuthFetch(null);
  }
});

test('oauth callback: junk code / connector shapes fail before DB and stay inert in redirect', async () => {
  const u = await signup('OAuth Guard Junk');
  await seedState(u.user.id, 'state-guard-secret-2');
  let fetched = false;
  integrations.setOAuthFetch(async () => { fetched = true; return new Response('{}', { status: 200 }); });
  try {
    // Object/array/oversized code with the REAL state: must not burn the state.
    for (const code of [{ $gt: '' }, ['x'], 'x'.repeat(5000), '']) {
      const out = await integrations.handleOAuthCallback('google_drive', { code, state: 'state-guard-secret-2' });
      assert.match(out, /status=error/);
    }
    assert.ok(await OAuthState.findOne({ state: 'state-guard-secret-2' }), 'state not consumed by junk code');
    // Connector id trying to smuggle extra redirect params stays one value.
    const out = await integrations.handleOAuthCallback('x&status=pending&pending=evil', { code: 'c', state: 's' });
    const url = new URL(out, 'http://localhost');
    assert.equal(url.searchParams.get('status'), 'error');
    assert.equal(url.searchParams.get('pending'), null);
    assert.equal(fetched, false);
  } finally {
    integrations.setOAuthFetch(null);
  }
});

test('oauth callback route: object query and junk id are 400, provider error still redirects', async () => {
  const inject = await request.get('/v1/connectors/google_drive/callback?code=x&state[$gt]=');
  assert.equal(inject.status, 400);
  const junkId = await request.get('/v1/connectors/Google-Drive!/callback?code=x&state=y');
  assert.equal(junkId.status, 400);
  // User denied consent at the provider: no code, lands back in the app.
  const denied = await request.get('/v1/connectors/google_drive/callback?error=access_denied&state=whatever');
  assert.equal(denied.status, 302);
  assert.match(denied.headers.location, /status=error/);
});
