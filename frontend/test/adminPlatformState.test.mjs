import assert from 'node:assert/strict';
import test from 'node:test';
import { platformStateView, healthView } from '../src/features/admin/adminPlatformState.js';

const goodPlatform = {
  mode: 'production',
  testMessageLimit: 10,
  freeMessageLimit: 5,
  guestTokenCap: 20000,
  freeTokenCap: 50000,
  perMessageTokenCap: 25000,
  maxAccountsPerDevice: 3,
  modeChangedAt: '2026-12-19T10:00:00.000Z',
  modeChangedBy: 'owner@example.com',
  admins: [
    { email: 'owner@example.com', name: 'Owner', active: true, owner: true, grantedBy: null, grantedAt: null },
    { email: 'helper@example.com', name: null, active: false, owner: false, grantedBy: 'owner@example.com', grantedAt: '2026-12-18T10:00:00.000Z' },
  ],
};

const goodHealth = {
  checkedAt: '2026-12-03T11:26:33.244Z',
  api: { ok: true, uptimeSec: 4, node: 'v20.20.2', rssBytes: 88932352, heapUsedBytes: 25278992 },
  db: 'up',
  ai: { state: 'reachable', httpStatus: 200, ms: 1203 },
  host: { cpus: 2, load: [0.45, 0.36, 0.35], uptimeSec: 24673, totalBytes: 998359040, availableBytes: 563208192, swapTotalBytes: 3221221376, swapFreeBytes: 3109695488 },
  container: { limitBytes: 734003200, usedBytes: 161779712 },
  disk: { totalBytes: 102888095744, freeBytes: 95455076352 },
  queue: { huntsRunning: 0, huntsQueued: 0, huntsFailed24h: 1, maxConcurrentHunts: 1 },
  restarts: { last24h: 2, lastStartAt: '2026-12-03T11:08:25.948Z' },
  recentErrors: [{ at: '2026-12-03T11:20:00.000Z', message: 'boom' }],
};

test('real platform and health payloads pass through exact', () => {
  assert.deepEqual(platformStateView(goodPlatform), goodPlatform);
  assert.deepEqual(healthView(goodHealth), goodHealth);
  // Older health payload: ai not configured carries no httpStatus/ms.
  const older = { ...goodHealth, ai: { state: 'not_configured' }, queue: null, disk: null };
  assert.deepEqual(healthView(older), older);
});

test('junk payloads read as null, never throw', () => {
  for (const junk of [null, undefined, 'x', 5, [], true]) {
    assert.equal(platformStateView(junk), null);
    assert.equal(healthView(junk), null);
  }
});

test('platform limits outside backend ranges fall back, never pose as set', () => {
  const view = platformStateView({
    mode: 'staging',
    testMessageLimit: -5,
    freeMessageLimit: '5',
    guestTokenCap: 1e30,
    freeTokenCap: 2.5,
    perMessageTokenCap: true,
    maxAccountsPerDevice: 0,
    modeChangedAt: { x: 1 },
    modeChangedBy: { x: 1 },
    admins: 'nope',
  });
  assert.deepEqual(view, {
    mode: 'test',
    testMessageLimit: 10,
    freeMessageLimit: 5,
    guestTokenCap: 20000,
    freeTokenCap: 50000,
    perMessageTokenCap: 25000,
    maxAccountsPerDevice: 3,
    modeChangedAt: null,
    modeChangedBy: null,
    admins: [],
  });
  // Boundary values the backend allows stay exact, junk dates drop.
  const edge = platformStateView({
    testMessageLimit: 1000, freeMessageLimit: 0, guestTokenCap: 0,
    freeTokenCap: 100_000_000, perMessageTokenCap: 0, maxAccountsPerDevice: 100,
    modeChangedAt: 'not-a-date', modeChangedBy: 'x'.repeat(5000),
  });
  assert.equal(edge.testMessageLimit, 1000);
  assert.equal(edge.freeMessageLimit, 0);
  assert.equal(edge.freeTokenCap, 100_000_000);
  assert.equal(edge.maxAccountsPerDevice, 100);
  assert.equal(edge.modeChangedAt, null);
  assert.equal(edge.modeChangedBy.length, 254);
});

test('string booleans never fabricate owner/active, dup and junk admins drop', () => {
  const view = platformStateView({
    admins: [
      { email: 'Owner@Example.com', name: { x: 1 }, active: 'false', owner: 'false', grantedBy: { x: 1 }, grantedAt: 'junk' },
      { email: 'owner@example.com', name: 'Dupe', active: true, owner: true },
      { email: '../../etc/passwd', active: true, owner: true },
      { email: '', active: true },
      { email: 'helper@example.com', name: 'y'.repeat(5000), active: true, owner: false, grantedBy: 'z'.repeat(5000), grantedAt: '2026-12-18T10:00:00.000Z' },
      null,
      'junk',
    ],
  });
  assert.equal(view.admins.length, 2);
  assert.deepEqual(view.admins[0], {
    email: 'owner@example.com', name: null, active: false, owner: false, grantedBy: null, grantedAt: null,
  });
  assert.equal(view.admins[1].name.length, 60);
  assert.equal(view.admins[1].grantedBy.length, 254);
  assert.equal(view.admins[1].active, true);
});

test('admin list is bounded', () => {
  const view = platformStateView({
    admins: Array.from({ length: 5000 }, (_, i) => ({ email: `a${i}@example.com` })),
  });
  assert.ok(view.admins.length <= 500);
});

test('health junk never fabricates running/connected or reaches React raw', () => {
  const view = healthView({
    checkedAt: 'x',
    api: { ok: 'false', uptimeSec: -1, node: { x: 1 }, rssBytes: NaN, heapUsedBytes: Infinity },
    db: 'sideways',
    ai: { state: '__proto__', httpStatus: '200', ms: { x: 1 } },
    host: { cpus: { x: 1 }, load: [0.5, 'x', {}, -1, 1e30], uptimeSec: '9', totalBytes: -5, availableBytes: null, swapTotalBytes: 'x', swapFreeBytes: {} },
    container: { limitBytes: 'x', usedBytes: -1 },
    disk: { totalBytes: {}, freeBytes: -1 },
    queue: { huntsRunning: { x: 1 }, huntsQueued: -2, huntsFailed24h: '1', maxConcurrentHunts: 1.5 },
    restarts: { last24h: '2', lastStartAt: 'junk' },
    recentErrors: [
      { at: 'junk', message: { x: 1 } },
      { at: '2026-12-03T11:20:00.000Z', message: 'm'.repeat(5000) },
      null,
      ...Array.from({ length: 50 }, (_, i) => ({ at: '2026-12-03T11:20:00.000Z', message: `e${i}` })),
    ],
  });
  assert.equal(view.checkedAt, null);
  assert.deepEqual(view.api, { ok: false, uptimeSec: null, node: null, rssBytes: null, heapUsedBytes: null });
  assert.equal(view.db, null);
  assert.deepEqual(view.ai, { state: null, httpStatus: null, ms: null });
  assert.equal(view.host.cpus, null);
  assert.deepEqual(view.host.load, [0.5]);
  assert.equal(view.host.totalBytes, null);
  assert.deepEqual(view.container, { limitBytes: null, usedBytes: null });
  assert.deepEqual(view.disk, { totalBytes: null, freeBytes: null });
  assert.deepEqual(view.queue, { huntsRunning: null, huntsQueued: null, huntsFailed24h: null, maxConcurrentHunts: null });
  assert.deepEqual(view.restarts, { last24h: null, lastStartAt: null });
  assert.ok(view.recentErrors.length <= 10);
  assert.equal(view.recentErrors[0].message.length, 300);
  assert.equal(view.recentErrors[0].at, '2026-12-03T11:20:00.000Z');
});

test('missing health sections read as unknown, not down', () => {
  const view = healthView({});
  assert.equal(view.api, null);
  assert.equal(view.db, null);
  assert.equal(view.host, null);
  assert.equal(view.ai, null);
  assert.equal(view.queue, null);
  assert.equal(view.disk, null);
  assert.deepEqual(view.recentErrors, []);
});

test('junk fuzz never throws and keeps types renderable', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const junk = () => {
    const pool = [null, undefined, NaN, Infinity, -1, 0, 1e30, 'x', '', {}, [], { a: 1 }, [1], true, 'false', '2026-12-19T00:00:00.000Z', 3.5, 'a@example.com', '__proto__'];
    return pool[Math.floor(rand() * pool.length)];
  };
  const row = (keys) => Object.fromEntries(keys.map((k) => [k, junk()]));
  for (let i = 0; i < 3000; i += 1) {
    const p = platformStateView({
      ...row(['mode', 'testMessageLimit', 'freeMessageLimit', 'guestTokenCap', 'freeTokenCap', 'perMessageTokenCap', 'maxAccountsPerDevice', 'modeChangedAt', 'modeChangedBy']),
      admins: [row(['email', 'name', 'active', 'owner', 'grantedBy', 'grantedAt']), row(['email', 'name', 'active', 'owner', 'grantedBy', 'grantedAt'])],
    });
    assert.ok(p.mode === 'test' || p.mode === 'production');
    for (const n of [p.testMessageLimit, p.freeMessageLimit, p.guestTokenCap, p.freeTokenCap, p.perMessageTokenCap, p.maxAccountsPerDevice]) {
      assert.ok(Number.isInteger(n) && n >= 0);
    }
    const emails = new Set();
    for (const a of p.admins) {
      assert.match(a.email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/);
      assert.ok(!emails.has(a.email));
      emails.add(a.email);
      assert.equal(typeof a.active, 'boolean');
      assert.equal(typeof a.owner, 'boolean');
      assert.ok(a.name === null || typeof a.name === 'string');
      assert.ok(a.grantedBy === null || typeof a.grantedBy === 'string');
    }
    const h = healthView({
      checkedAt: junk(),
      api: row(['ok', 'uptimeSec', 'node', 'rssBytes', 'heapUsedBytes']),
      db: junk(),
      ai: row(['state', 'httpStatus', 'ms']),
      host: { ...row(['cpus', 'uptimeSec', 'totalBytes', 'availableBytes', 'swapTotalBytes', 'swapFreeBytes']), load: [junk(), junk(), junk(), junk()] },
      container: row(['limitBytes', 'usedBytes']),
      disk: row(['totalBytes', 'freeBytes']),
      queue: row(['huntsRunning', 'huntsQueued', 'huntsFailed24h', 'maxConcurrentHunts']),
      restarts: row(['last24h', 'lastStartAt']),
      recentErrors: [row(['at', 'message']), row(['at', 'message'])],
    });
    assert.ok(h.db === null || h.db === 'up' || h.db === 'down');
    if (h.api) assert.equal(typeof h.api.ok, 'boolean');
    if (h.ai) assert.ok(h.ai.state === null || ['reachable', 'error', 'unreachable', 'not_configured', 'unknown'].includes(h.ai.state));
    for (const e of h.recentErrors) assert.equal(typeof e.message, 'string');
    for (const n of h.host?.load ?? []) assert.ok(Number.isFinite(n) && n >= 0);
  }
});
