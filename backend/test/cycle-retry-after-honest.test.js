/**
 * Cron cycle 2026-12-19 (backend): Retry-After was dishonest both ways.
 *
 * Armory platformFetch did Number(retry-after) * 1000: an HTTP-date or
 * junk header gave NaN (setTimeout ~0 — instant hammer-retries against
 * a platform that just asked us to slow down, TimeoutNaNWarning in the
 * log), "-5" hammered too, and "999999999" was relayed to our own
 * client as a ~31-year Retry-After. A wait longer than the 30 s sleep
 * cap was also retried early into another 429.
 *
 * Our own rate limiter answered Retry-After with the full window, so
 * an auth lockout said "wait 900 s" even when the bucket reset in 3 s.
 *
 * Now: the header is parsed by lib/retryAfter (seconds or HTTP-date,
 * 30 min cap, junk -> 5 s default, 1 s floor), waits over 30 s surface
 * immediately with the honest capped value, and the limiter answers
 * from the bucket's real reset time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const armory = await import('../src/services/armory.js');
const { retryAfterSecondsFor } = await import('../src/middleware/rateLimit.js');
const { parseRetryAfterMs, RETRY_AFTER_CAP_MS } = await import('../src/lib/retryAfter.js');

const BASE = 'https://api.example.com';
const reply429 = (ra) => new Response('{}', { status: 429, headers: ra ? { 'Retry-After': ra } : {} });
const ok = () => new Response('{"ok":1}', { status: 200 });

test('platformFetch: HTTP-date Retry-After is honoured, not hammered', async () => {
  let calls = 0;
  armory.setPlatformFetch(async () => {
    calls += 1;
    return calls < 2 ? reply429(new Date(Date.now() + 3000).toUTCString()) : ok();
  });
  try {
    const t0 = Date.now();
    assert.deepEqual(await armory.platformFetch(BASE, 'x', { retries: 3 }), { ok: 1 });
    assert.ok(Date.now() - t0 >= 1800, `waited only ${Date.now() - t0}ms`);
    assert.equal(calls, 2);
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: junk / negative Retry-After defaults to 5s, never NaN', async () => {
  for (const ra of ['soon-ish', '-5', '']) {
    armory.setPlatformFetch(async () => reply429(ra));
    try {
      await assert.rejects(
        armory.platformFetch(BASE, 'x', { retries: 0 }),
        (err) => err.code === 'rate_limited' && err.retryAfterSeconds === 5,
      );
    } finally { armory.setPlatformFetch(null); }
  }
});

test('platformFetch: zero Retry-After floors at 1s, not a hammer', async () => {
  let calls = 0;
  armory.setPlatformFetch(async () => { calls += 1; return reply429('0'); });
  try {
    const t0 = Date.now();
    await assert.rejects(
      armory.platformFetch(BASE, 'x', { retries: 1 }),
      (err) => err.code === 'rate_limited' && err.retryAfterSeconds === 1,
    );
    assert.ok(Date.now() - t0 >= 900, `retried after only ${Date.now() - t0}ms`);
    assert.equal(calls, 2);
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: huge Retry-After is capped and surfaced, not slept or relayed raw', async () => {
  let calls = 0;
  armory.setPlatformFetch(async () => { calls += 1; return reply429('999999999'); });
  try {
    const t0 = Date.now();
    await assert.rejects(
      armory.platformFetch(BASE, 'x', { retries: 3 }),
      (err) => err.code === 'rate_limited' && err.retryAfterSeconds === RETRY_AFTER_CAP_MS / 1000,
    );
    assert.ok(Date.now() - t0 < 1000, 'must not park the request');
    assert.equal(calls, 1, 'must not retry before the platform allows');
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: wait over the sleep cap surfaces honestly at once', async () => {
  let calls = 0;
  armory.setPlatformFetch(async () => { calls += 1; return reply429('60'); });
  try {
    await assert.rejects(
      armory.platformFetch(BASE, 'x', { retries: 3 }),
      (err) => err.code === 'rate_limited' && err.retryAfterSeconds === 60,
    );
    assert.equal(calls, 1);
  } finally { armory.setPlatformFetch(null); }
});

test('platformFetch: missing header defaults to 5s; plain seconds still retry', async () => {
  armory.setPlatformFetch(async () => reply429(null));
  try {
    await assert.rejects(
      armory.platformFetch(BASE, 'x', { retries: 0 }),
      (err) => err.retryAfterSeconds === 5,
    );
  } finally { armory.setPlatformFetch(null); }

  let calls = 0;
  armory.setPlatformFetch(async () => { calls += 1; return calls < 2 ? reply429('1') : ok(); });
  try {
    assert.deepEqual(await armory.platformFetch(BASE, 'x', { retries: 2 }), { ok: 1 });
    assert.equal(calls, 2);
  } finally { armory.setPlatformFetch(null); }
});

test('parseRetryAfterMs: seconds, dates, junk, cap (lib home, brakes re-export)', async () => {
  assert.equal(parseRetryAfterMs('30'), 30000);
  assert.equal(parseRetryAfterMs(null), null);
  assert.equal(parseRetryAfterMs('junk'), null);
  assert.equal(parseRetryAfterMs('-5'), null); // not a year via Date.parse
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs('999999999'), RETRY_AFTER_CAP_MS);
  const brakes = await import('../src/services/brakes.js');
  assert.equal(brakes.parseRetryAfterMs, parseRetryAfterMs);
  assert.equal(brakes.RETRY_AFTER_CAP_MS, RETRY_AFTER_CAP_MS);
});

test('limiter Retry-After: real reset time, bounded by the window', () => {
  const now = 1_000_000;
  const req = (resetMs) => ({ rateLimit: { resetTime: new Date(resetMs) } });
  // Auth window 15 min, bucket resets in 3 s -> say 3, not 900.
  assert.equal(retryAfterSecondsFor(req(now + 3000), 15 * 60_000, now), 3);
  assert.equal(retryAfterSecondsFor(req(now + 2500), 60_000, now), 3); // ceil
  assert.equal(retryAfterSecondsFor(req(now - 5000), 60_000, now), 1); // already reset: floor
  assert.equal(retryAfterSecondsFor(req(now + 999_000), 60_000, now), 60); // skew: cap at window
  assert.equal(retryAfterSecondsFor({}, 60_000, now), 60); // no reset known: full window
  assert.equal(retryAfterSecondsFor({ rateLimit: { resetTime: 'junk' } }, 60_000, now), 60);
  assert.equal(retryAfterSecondsFor(null, 4000, now), 4);
});
