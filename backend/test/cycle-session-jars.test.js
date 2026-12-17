/**
 * Per-actor session cookie jars: RFC 6265 capture/replay rules, actor
 * isolation (unauth never authenticated), sealed persistence (no raw
 * values in graph/evidence/results), credential-epoch invalidation,
 * and differential integration (login rotation, redirect hops).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b0ss-jars-'));
process.env.DATA_DIR = path.join(tmpDir, 'data');

const { FsStore } = await import('../src/storage/fsStore.js');
const { setStore } = await import('../src/storage/userData.js');
setStore(new FsStore(path.join(tmpDir, 'data')));

const {
  CookieJar, applyCaptureEvents, loadJarsIn, saveJarsIn, splitSetCookieHeader,
} = await import('../src/services/sessionJars.js');
const { runDifferential } = await import('../src/services/differential.js');
const { loadGraph, withHuntGraph } = await import('../src/services/huntGraph.js');
const { ensureAuthz, registerActorIn } = await import('../src/services/authzMatrix.js');
const { readEvidence } = await import('../src/services/evidence.js');
const { errors } = await import('../src/lib/errors.js');

const USER = '0123456789abcdef01234567';
let chatSeq = 0;
const chat = () => `jar-chat-${++chatSeq}`;
const NOW = Date.parse('2026-12-18T00:00:00Z');
const cap = (jar, url, setCookie, opts = {}) =>
  jar.capture(url, { 'set-cookie': setCookie }, { now: NOW, scopeOk: true, ...opts });

test('jar rules: domain/path/secure/expiry/default-path', () => {
  const jar = new CookieJar('A');
  // Domain cookie: sent to subdomains, not to sibling/apex-mismatch.
  cap(jar, 'https://api.example.com/login', 'session_id=aaa; Domain=example.com; Path=/; Secure; HttpOnly');
  assert.match(jar.cookieHeaderFor('https://api.example.com/me', { now: NOW }), /session_id=aaa/);
  assert.match(jar.cookieHeaderFor('https://www.example.com/me', { now: NOW }), /session_id=aaa/);
  assert.equal(jar.cookieHeaderFor('https://example.com.evil.com/me', { now: NOW }), null);
  assert.equal(jar.cookieHeaderFor('http://api.example.com/me', { now: NOW }), null, 'Secure never over http');
  // Host-only cookie: not sent to subdomains.
  cap(jar, 'https://api.example.com/login', 'hostonly=bbb; Path=/');
  assert.doesNotMatch(jar.cookieHeaderFor('https://sub.api.example.com/', { now: NOW }) ?? '', /hostonly/);
  // Path scoping + default-path.
  cap(jar, 'https://api.example.com/app/login', 'scoped=ccc');
  assert.match(jar.cookieHeaderFor('https://api.example.com/app/home', { now: NOW }), /scoped=ccc/);
  assert.doesNotMatch(jar.cookieHeaderFor('https://api.example.com/other', { now: NOW }) ?? '', /scoped/);
  assert.doesNotMatch(jar.cookieHeaderFor('https://api.example.com/application', { now: NOW }) ?? '', /scoped/);
  // Longer path sorts first.
  cap(jar, 'https://api.example.com/app/x', 'dup=deep; Path=/app');
  cap(jar, 'https://api.example.com/', 'dup=root; Path=/');
  const header = jar.cookieHeaderFor('https://api.example.com/app/x', { now: NOW });
  assert.ok(header.indexOf('dup=deep') < header.indexOf('dup=root'));
  // Expiry: Max-Age deletion, past Expires, 72h cap.
  cap(jar, 'https://api.example.com/', 'hostonly=gone; Path=/; Max-Age=0');
  assert.doesNotMatch(jar.cookieHeaderFor('https://api.example.com/', { now: NOW }) ?? '', /hostonly/);
  cap(jar, 'https://api.example.com/', 'old=ddd; Path=/; Expires=Wed, 01 Jan 2020 00:00:00 GMT');
  assert.doesNotMatch(jar.cookieHeaderFor('https://api.example.com/', { now: NOW }) ?? '', /old=/);
  cap(jar, 'https://api.example.com/', 'long=eee; Path=/; Max-Age=31536000');
  assert.match(jar.cookieHeaderFor('https://api.example.com/', { now: NOW + 71 * 3600e3 }), /long=eee/);
  assert.doesNotMatch(jar.cookieHeaderFor('https://api.example.com/', { now: NOW + 73 * 3600e3 }) ?? '', /long=/);
});

test('jar refusals: planting, prefixes, public suffix, no scope check', () => {
  const jar = new CookieJar('A');
  const refused = (url, sc) => cap(jar, url, sc).refused[0]?.reason;
  assert.equal(refused('https://api.example.com/', 'x=1; Domain=other.com'), 'domain-mismatch');
  assert.equal(refused('https://api.example.com/', 'x=1; Domain=com'), 'public-suffix');
  assert.equal(refused('https://foo.github.io/', 'x=1; Domain=github.io'), 'public-suffix');
  assert.equal(refused('https://api.example.com/', '__Host-s=1; Path=/app; Secure'), 'host-prefix');
  assert.equal(refused('https://api.example.com/', '__Secure-s=1; Path=/'), 'secure-prefix');
  assert.equal(refused('http://api.example.com/', 's=1; Secure; Path=/'), 'secure-over-http');
  assert.equal(jar.summary({ now: NOW }).cookies, 0);
  // Capture without a scope check is refused in code.
  const out = jar.capture('https://api.example.com/', { 'set-cookie': 'session_id=zzz; Path=/' }, { now: NOW });
  assert.equal(out.refused[0].reason, 'not-scope-checked');
  assert.equal(jar.summary({ now: NOW }).cookies, 0);
  // Combined header splitting survives Expires commas.
  assert.equal(splitSetCookieHeader('a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, b=2; Path=/').length, 2);
});

test('actor isolation: unauth refuses auth cookies and A/B session values', () => {
  const jars = { unauth: new CookieJar('unauth'), A: new CookieJar('A'), B: new CookieJar('B') };
  cap(jars.A, 'https://api.example.com/login', 'session_id=alice-secret; Path=/; Secure');
  cap(jars.B, 'https://api.example.com/login', 'session_id=bob-secret; Path=/; Secure');
  // Unauth: auth-named refused, anon (csrf/cart) kept.
  let out = applyCaptureEvents(jars, 'unauth', [{
    url: 'https://api.example.com/',
    headers: { 'set-cookie': 'session_id=alice-secret; Path=/, csrftoken=anon1; Path=/, cart=42; Path=/' },
  }], { now: NOW });
  assert.deepEqual(out.stored.sort(), ['cart', 'csrftoken']);
  assert.equal(out.refused[0].reason, 'unauth-auth-cookie');
  // Innocuous name, Alice's exact session value: still refused.
  out = applyCaptureEvents(jars, 'unauth', [{
    url: 'https://api.example.com/', headers: { 'set-cookie': 'prefs=alice-secret; Path=/' },
  }], { now: NOW });
  assert.equal(out.refused[0].reason, 'matches-auth-session-value');
  const unauthHeader = jars.unauth.cookieHeaderFor('https://api.example.com/', { now: NOW });
  assert.doesNotMatch(unauthHeader, /alice-secret|bob-secret|session_id/);
  assert.match(jars.A.cookieHeaderFor('https://api.example.com/', { now: NOW }), /alice-secret/);
  assert.doesNotMatch(jars.A.cookieHeaderFor('https://api.example.com/', { now: NOW }), /bob-secret/);
  assert.doesNotMatch(jars.B.cookieHeaderFor('https://api.example.com/', { now: NOW }), /alice-secret/);
  // Seeding unauth from a pasted Cookie header is a no-op.
  assert.deepEqual(jars.unauth.seedFromCookieHeader('https://api.example.com/', 'session_id=alice-secret').seeded, []);
});

test('sealed persistence: graph holds no raw values; epoch change clears', async () => {
  const chatId = chat();
  await withHuntGraph(USER, chatId, (graph) => {
    const authz = ensureAuthz(graph);
    registerActorIn(graph, { label: 'A', vaultRef: 'vault:one', authKind: 'vault' });
    const jars = loadJarsIn(authz, { now: NOW });
    cap(jars.A, 'https://api.example.com/login', 'session_id=alice-secret; Path=/; Secure');
    saveJarsIn(authz, jars, { now: NOW });
  });
  const graph = await loadGraph(USER, chatId);
  assert.ok(!JSON.stringify(graph).includes('alice-secret'), 'raw cookie value never in graph.json');
  assert.deepEqual(graph.authz.jars.A.names, ['session_id']);
  const jars = loadJarsIn(ensureAuthz(graph), { now: NOW });
  assert.match(jars.A.cookieHeaderFor('https://api.example.com/', { now: NOW }), /alice-secret/);
  // Re-login: new vaultRef bumps epoch -> jar cleared on next load.
  await withHuntGraph(USER, chatId, (g) => {
    registerActorIn(g, { label: 'A', vaultRef: 'vault:two', authKind: 'vault' });
  });
  const graph2 = await loadGraph(USER, chatId);
  const jars2 = loadJarsIn(ensureAuthz(graph2), { now: NOW });
  assert.equal(jars2.A.summary({ now: NOW }).cookies, 0);
  assert.equal(jars2.A.epoch, 2);
});

test('differential: login rotation captured, replayed per actor, no leakage', async () => {
  const chatId = chat();
  const seen = [];
  const transport = async (url, opts) => {
    const cookie = opts.headers.Cookie ?? '';
    seen.push({ url, cookie });
    if (url.endsWith('/login')) {
      // Login as whoever the pasted seed says; server rotates session.
      const who = cookie.includes('seed-a') ? 'alice' : cookie.includes('seed-b') ? 'bob' : null;
      if (!who) return { status: 401, headers: { 'set-cookie': 'session_id=anon-fixated; Path=/; Secure' }, body: '{"error":"login"}' };
      return {
        status: 200,
        headers: { 'set-cookie': `session_id=${who}-rotated; Path=/; Secure; HttpOnly, csrftoken=csrf-${who}; Path=/` },
        body: '{"ok":true}',
      };
    }
    if (cookie.includes('alice-rotated')) return { status: 200, headers: {}, body: '{"id":2,"email":"a@example.com"}' };
    if (cookie.includes('bob-rotated')) return { status: 403, headers: {}, body: '{"error":"forbidden"}' };
    return { status: 401, headers: {}, body: '{"error":"login required"}' };
  };
  const base = {
    assertScope: async () => {}, transport, force: true,
    request: { method: 'GET', url: 'https://api.example.com/login' },
    actors: [
      { label: 'unauth' },
      { label: 'A', headers: { Cookie: 'session_id=seed-a' } },
      { label: 'B', headers: { Cookie: 'session_id=seed-b' } },
    ],
    ownerActor: 'A', sensitivity: 'private',
  };
  const login = await runDifferential(USER, chatId, base);
  assert.ok(!JSON.stringify(login).includes('alice-rotated'), 'values never in tool result');
  assert.ok(!JSON.stringify(login).includes('seed-a'));
  assert.deepEqual(login.sessions.find((s) => s.actor === 'A').names, ['csrftoken', 'session_id']);
  assert.equal(login.sessions.find((s) => s.actor === 'unauth').cookies, 0, 'unauth jar refused the fixated session');
  assert.ok(login.warnings.some((w) => w.includes('unauth-auth-cookie')));

  // Second run: NO pasted headers — jars replay each actor's session.
  seen.length = 0;
  const out = await runDifferential(USER, chatId, {
    ...base,
    request: { method: 'GET', url: 'https://api.example.com/users/2/profile' },
    actors: [{ label: 'unauth' }, { label: 'A' }, { label: 'B' }],
  });
  assert.equal(out.results.find((r) => r.label === 'A').status, 200);
  assert.equal(out.results.find((r) => r.label === 'B').status, 403);
  assert.equal(out.results.find((r) => r.label === 'unauth').status, 401);
  assert.deepEqual(out.hints, []);
  const cookiesSent = seen.map((s) => s.cookie);
  assert.ok(cookiesSent.some((c) => c.includes('alice-rotated') && !c.includes('bob')));
  assert.ok(cookiesSent.some((c) => c.includes('bob-rotated') && !c.includes('alice')));
  assert.ok(cookiesSent.some((c) => !c.includes('rotated') && !c.includes('session_id')), 'unauth sent no session');
  for (const ref of out.evidenceRefs) {
    const { evidence } = await readEvidence(USER, chatId, ref);
    assert.ok(!JSON.stringify(evidence).includes('rotated'), 'values never in evidence');
  }
  const graph = await loadGraph(USER, chatId);
  assert.ok(!JSON.stringify(graph).includes('alice-rotated'));
});

test('differential: redirect hop capture + cookie never crosses hosts', async () => {
  const chatId = chat();
  const seen = [];
  const transport = async (url, opts) => {
    seen.push({ url, cookie: opts.headers.Cookie ?? '' });
    if (url === 'https://api.example.com/login') {
      return {
        status: 302,
        headers: { location: 'https://api.example.com/home', 'set-cookie': 'session_id=hop-secret; Path=/; Secure' },
        body: '',
      };
    }
    if (url === 'https://api.example.com/home') {
      return { status: 302, headers: { location: 'https://other.example.com/landing' }, body: '' };
    }
    return { status: 200, headers: {}, body: '{"ok":true}' };
  };
  const out = await runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/login' },
    actors: [{ label: 'A', headers: { Cookie: 'session_id=seed' } }, { label: 'unauth' }],
    assertScope: async () => {}, transport, force: true,
  });
  // Same-host redirect carried the just-rotated cookie (browser behaviour).
  assert.ok(seen.some((s) => s.url.endsWith('/home') && s.cookie.includes('hop-secret')));
  // Cross-host redirect: host-only jar cookie stays behind.
  const landing = seen.filter((s) => s.url.includes('other.example.com'));
  assert.ok(landing.length >= 1 && landing.every((s) => !s.cookie.includes('hop-secret') && !s.cookie.includes('seed')));
  assert.ok(!JSON.stringify(out).includes('hop-secret'));
});

test('differential: out-of-scope hop captures nothing; freshSession reseeds', async () => {
  const chatId = chat();
  const transport = async (url) => {
    if (url.includes('evil')) return { status: 200, headers: { 'set-cookie': 'session_id=evil; Path=/' }, body: '{}' };
    return {
      status: 302,
      headers: { location: 'https://evil.example.net/x', 'set-cookie': 'session_id=good; Path=/; Secure' },
      body: '',
    };
  };
  await assert.rejects(runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/login' },
    actors: [{ label: 'A' }, { label: 'unauth' }],
    assertScope: async (url) => { if (url.includes('evil')) throw errors.forbidden('not in scope'); },
    transport, force: true,
  }), /not in scope/);
  let graph = await loadGraph(USER, chatId);
  let jars = loadJarsIn(ensureAuthz(graph));
  assert.match(jars.A.cookieHeaderFor('https://api.example.com/') ?? '', /session_id=good/, 'in-scope hop captured');
  assert.doesNotMatch(jars.A.cookieHeaderFor('https://evil.example.net/') ?? '', /evil/);

  // freshSession: old jar dropped, explicit seed replaces it.
  const seen = [];
  await runDifferential(USER, chatId, {
    request: { method: 'GET', url: 'https://api.example.com/users/2' },
    actors: [{ label: 'A', headers: { Cookie: 'session_id=new-login' }, freshSession: true }, { label: 'unauth' }],
    assertScope: async () => {},
    transport: async (url, opts) => { seen.push(opts.headers.Cookie ?? ''); return { status: 200, headers: {}, body: '{}' }; },
  });
  assert.ok(seen.some((c) => c.includes('new-login') && !c.includes('session_id=good')));
  graph = await loadGraph(USER, chatId);
  jars = loadJarsIn(ensureAuthz(graph));
  assert.match(jars.A.cookieHeaderFor('https://api.example.com/'), /new-login/);
});
