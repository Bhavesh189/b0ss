/**
 * Cron cycle 2026-12-19 (backend): POST /auth/google is unauthenticated and
 * verifyGoogleIdToken refetched Google's JWKS on EVERY unknown kid, with no
 * single-flight — forged tokens with random kids forced unbounded outbound
 * fetches from the 1 GB VM. The JWKS body was also read unbounded
 * (res.json()), Cache-Control max-age was honoured without a cap (stale keys
 * pinned for weeks), one malformed JWK crashed the whole load, and an
 * empty/malformed refresh evicted working cached keys. Now: single-flight
 * fetch, unknown-kid refetch cooldown, bounded body, capped TTL, malformed
 * keys skipped, working cache never evicted by a bad refresh, token/kid/sub
 * shape bounds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const keyA = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyB = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

// Mutable fake Google: tests flip mode/keys between cases.
const fake = { hits: 0, mode: 'ok', maxAge: 300, delayMs: 0, keys: [{ key: keyA, kid: 'kid-a' }] };
const server = http.createServer(async (_req, res) => {
  fake.hits += 1;
  if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs));
  if (fake.mode === 'huge') {
    res.writeHead(200, { 'Content-Type': 'application/json' }); // chunked, no content-length
    res.write('{"keys":[],"pad":"');
    res.end('x'.repeat(400 * 1024) + '"}');
    return;
  }
  if (fake.mode === 'garbage') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('not json at all');
    return;
  }
  if (fake.mode === 'empty') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    res.end(JSON.stringify({ keys: [] }));
    return;
  }
  const keys = fake.keys.map(({ key, kid }) => ({ ...key.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }));
  if (fake.mode === 'one-bad-key') keys.unshift({ kty: 'RSA', kid: 'bad', n: '!!!not-base64!!!', e: 'AQAB' });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${fake.maxAge}` });
  res.end(JSON.stringify({ keys }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.GOOGLE_JWKS_URL = `http://127.0.0.1:${server.address().port}/certs`;

const { verifyGoogleIdToken, resetGoogleKeyCache } = await import('../src/lib/googleIdToken.js');
test.after(() => new Promise((r) => server.close(r)));

function token({ key = keyA, kid = 'kid-a', sub = 'g-123', pad = '' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, sub,
    email: 'g@example.com', email_verified: true, iat: now, exp: now + 3600, pad,
  })}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url')}`;
}
const reset = (over = {}) => {
  Object.assign(fake, { hits: 0, mode: 'ok', maxAge: 300, delayMs: 0, keys: [{ key: keyA, kid: 'kid-a' }] }, over);
  resetGoogleKeyCache();
};

test('valid token verifies; forged random-kid tokens cannot force refetches', async () => {
  reset();
  assert.equal((await verifyGoogleIdToken(token())).sub, 'g-123');
  assert.equal(fake.hits, 1);
  // 25 forged tokens, parallel and sequential, each with a fresh random kid:
  // previously every one forced a JWKS fetch.
  const forged = Array.from({ length: 25 }, (_, i) => token({ kid: `random-${i}-${crypto.randomUUID()}` }));
  const results = await Promise.allSettled(forged.map((c) => verifyGoogleIdToken(c)));
  assert.ok(results.every((r) => r.status === 'rejected' && r.reason.code === 'google_token_invalid'));
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(verifyGoogleIdToken(token({ kid: `seq-${i}` })), /unknown signing key/);
  }
  assert.equal(fake.hits, 1, 'unknown kids inside the cooldown must not refetch');
  // The real key still works from cache afterwards.
  assert.equal((await verifyGoogleIdToken(token())).sub, 'g-123');
  assert.equal(fake.hits, 1);
});

test('concurrent first logins share one JWKS fetch (single-flight)', async () => {
  reset({ delayMs: 150 });
  const claims = await Promise.all(Array.from({ length: 20 }, () => verifyGoogleIdToken(token())));
  assert.ok(claims.every((c) => c.sub === 'g-123'));
  assert.equal(fake.hits, 1, '20 parallel cold logins = 1 fetch, not 20');
});

test('key rotation: unknown kid refetches once the cooldown has passed', async (t) => {
  reset();
  await verifyGoogleIdToken(token());
  assert.equal(fake.hits, 1);
  // Google rotates: only kid-b is published now.
  fake.keys = [{ key: keyB, kid: 'kid-b' }];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    t.mock.timers.tick(61_000); // past the unknown-kid cooldown, cache still "fresh" (max-age=300)
    const claims = await verifyGoogleIdToken(token({ key: keyB, kid: 'kid-b' }));
    assert.equal(claims.sub, 'g-123');
    assert.equal(fake.hits, 2, 'exactly one rotation refetch');
  } finally {
    t.mock.timers.reset();
  }
});

test('a huge Cache-Control max-age is capped, not honoured for weeks', async (t) => {
  reset({ maxAge: 999_999_999 });
  await verifyGoogleIdToken(token());
  assert.equal(fake.hits, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    t.mock.timers.tick(25 * 60 * 60 * 1000); // > 24h cap, far below the advertised max-age
    await verifyGoogleIdToken(token()); // token minted at the mocked "now"
    assert.equal(fake.hits, 2, 'cache expired at the cap and refetched');
  } finally {
    t.mock.timers.reset();
  }
});

test('oversized / garbage / empty JWKS never evicts working cached keys', async (t) => {
  reset();
  await verifyGoogleIdToken(token());
  assert.equal(fake.hits, 1);
  let tickMs = 0;
  for (const mode of ['huge', 'garbage', 'empty']) {
    fake.mode = mode;
    tickMs += 61_000; // each attempt must clear the previous attempt's cooldown
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      t.mock.timers.tick(tickMs); // allow the unknown-kid refetch attempt
      await assert.rejects(verifyGoogleIdToken(token({ kid: `unknown-${mode}` })), /unknown signing key/);
    } finally {
      t.mock.timers.reset();
    }
    fake.mode = 'ok';
    // Cached kid-a still verifies without another fetch: the bad refresh
    // did not replace the working cache.
    const hitsBefore = fake.hits;
    assert.equal((await verifyGoogleIdToken(token())).sub, 'g-123', mode);
    assert.equal(fake.hits, hitsBefore, `${mode}: served from preserved cache`);
  }
});

test('one malformed JWK does not break the valid keys beside it', async () => {
  reset({ mode: 'one-bad-key' });
  assert.equal((await verifyGoogleIdToken(token())).sub, 'g-123');
});

test('token shape bounds: oversized token, non-string kid, non-string sub refused', async () => {
  reset();
  await assert.rejects(verifyGoogleIdToken(token({ pad: 'x'.repeat(20_000) })), /malformed token/);
  await assert.rejects(verifyGoogleIdToken(token({ kid: 42 })), /unexpected signing algorithm/);
  await assert.rejects(verifyGoogleIdToken(token({ kid: 'k'.repeat(500) })), /unexpected signing algorithm/);
  await assert.rejects(verifyGoogleIdToken(token({ sub: { admin: true } })), /missing subject/);
  await assert.rejects(verifyGoogleIdToken(null), /malformed token/);
  assert.equal(fake.hits, 1, 'shape refusals happen without extra fetches');
});
