/**
 * Non-stop cycle — backend Admin Platform/Health rows must read junk-safe
 * at source. The frontend coerces GET /admin/platform + /admin/health
 * before render (admin/adminPlatformState.js), but the backend passed
 * stored rows raw: unbounded test/free message limits posed as set (and
 * opened the gate), duplicate/case-variant/path-like admin emails
 * rendered two Remove buttons (an owner duplicate even looked
 * removable), object/unbounded name/grantedBy/modeChangedBy and junk
 * dates reached clients, admins/owners were unbounded, and a torn
 * admins field threw in apply() so the whole platform state wedged on
 * the last good copy. Health sub-sources (queue counts, the boots file,
 * remembered errors, container/host byte parsing) likewise reached
 * clients raw. Mappers now apply the frontend caps/closed sets at
 * source; valid payloads keep exact shapes. Zero confirmed bugs; no
 * hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

// Owner list with a duplicate and junk entries, like a hand-edited env.
process.env.ADMIN_EMAILS = 'Owner@Example.com, owner@example.com, not-an-email, ../../evil, second-owner@example.com';
process.env.GUEST_MESSAGE_LIMIT = '5';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth } = t;
const { User } = await import('../src/db/models/account.js');
const { config } = await import('../src/config/env.js');
const {
  PlatformState, loadPlatformState, publicState, isAdminEmail, grantedAdminEmails,
} = await import('../src/services/platformState.js');
const { serverHealth, rememberError, toPublicHealth } = await import('../src/services/serverHealth.js');

const now = new Date();
const oid = () => new mongoose.Types.ObjectId();
let admin;

// Raw inserts bypass Mongoose casting, like a torn/legacy stored row.
async function putState(doc) {
  await PlatformState.collection.deleteMany({});
  await PlatformState.collection.insertOne({ key: 'platform', createdAt: now, updatedAt: now, ...doc });
  await loadPlatformState();
}

test('valid platform payload keeps exact shape, owners deduped', async () => {
  admin = await t.signupAdmin('Owner Name', 'owner@example.com');
  await User.collection.insertOne({
    _id: oid(), name: 'Helper Name', email: 'helper@example.com',
    googleEmail: 'helper@example.com', googleSub: 'g-helper', isGuest: false,
    createdAt: now, updatedAt: now,
  });
  const grantedAt = new Date('2026-12-18T10:00:00.000Z');
  const modeChangedAt = new Date('2026-12-19T10:00:00.000Z');
  await putState({
    mode: 'production', testMessageLimit: 25, freeMessageLimit: 7,
    guestTokenCap: 20000, freeTokenCap: 50000, perMessageTokenCap: 25000,
    maxAccountsPerDevice: 3, modeChangedAt, modeChangedBy: 'owner@example.com',
    governor: null, governorChangedAt: null, governorChangedBy: null, governorAudit: [],
    admins: [{ email: 'helper@example.com', grantedBy: 'owner@example.com', grantedAt }],
  });
  const res = await request.get('/v1/admin/platform').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, {
    mode: 'production',
    testMessageLimit: 25,
    freeMessageLimit: 7,
    guestTokenCap: 20000,
    freeTokenCap: 50000,
    perMessageTokenCap: 25000,
    maxAccountsPerDevice: 3,
    modeChangedAt: '2026-12-19T10:00:00.000Z',
    modeChangedBy: 'owner@example.com',
    admins: [
      { email: 'owner@example.com', name: 'Owner Name', active: true, owner: true, grantedBy: null, grantedAt: null },
      { email: 'second-owner@example.com', name: null, active: false, owner: true, grantedBy: null, grantedAt: null },
      { email: 'helper@example.com', name: 'Helper Name', active: true, owner: false, grantedBy: 'owner@example.com', grantedAt: '2026-12-18T10:00:00.000Z' },
    ],
  });
  const state = publicState();
  assert.deepEqual(state.owners, ['owner@example.com', 'second-owner@example.com']);
  assert.deepEqual(state.admins, [
    { email: 'helper@example.com', grantedBy: 'owner@example.com', grantedAt: '2026-12-18T10:00:00.000Z' },
  ]);
  assert.equal(state.governor, null);
  assert.deepEqual(state.governorAudit, []);
});

test('junk platform row never poses as set/owner, leaks objects, or wedges state', async () => {
  // Torn account rows behind two granted admins: object name, huge name.
  await User.collection.updateOne({ googleEmail: 'helper@example.com' }, { $set: { name: { x: 1 } } });
  await User.collection.insertOne({
    _id: oid(), name: 'n'.repeat(5000), email: 'second@example.com',
    googleEmail: 'second@example.com', googleSub: 'g-second', isGuest: false,
    createdAt: now, updatedAt: now,
  });
  const many = Array.from({ length: 600 }, (_, i) => ({
    email: `bulk${i}@example.com`, grantedBy: 'owner@example.com', grantedAt: now,
  }));
  await putState({
    mode: 'staging',
    testMessageLimit: 100000, // huge: posed as set, gate effectively open
    freeMessageLimit: 100000,
    guestTokenCap: '20000',
    freeTokenCap: -5,
    perMessageTokenCap: 2.5,
    maxAccountsPerDevice: 1000,
    modeChangedAt: { x: 1 },
    modeChangedBy: 'm'.repeat(5000),
    governor: 'junk-string',
    governorChangedAt: 'not-a-date',
    governorChangedBy: { x: 1 },
    governorAudit: [
      null,
      'junk',
      { at: 'junk', by: { x: 1 }, before: { capacity: 1e30 }, after: 'nope' },
      ...Array.from({ length: 30 }, (_, i) => ({
        at: '2026-12-19T10:00:00.000Z', by: `a${i}@example.com`, before: null,
        after: { capacity: 10, refillPerSec: 1, baseBackoffMs: 100, maxBackoffMs: 1000, waitBudgetMs: 5000 },
      })),
    ],
    admins: [
      null,
      'junk',
      { email: { x: 1 }, grantedBy: 'owner@example.com' },
      { email: ' Helper@Example.com ', grantedBy: { x: 1 }, grantedAt: 'not-a-date' },
      { email: 'helper@example.com', grantedBy: 'dup@example.com', grantedAt: now },
      { email: '../../etc/passwd', grantedBy: 'owner@example.com', grantedAt: now },
      { email: `${'a'.repeat(300)}@example.com`, grantedBy: 'owner@example.com', grantedAt: now },
      { email: 'owner@example.com', grantedBy: 'sneaky@example.com', grantedAt: now },
      { email: 'second@example.com', grantedBy: 'g'.repeat(5000), grantedAt: { x: 1 } },
      ...many,
    ],
  });

  const state = publicState();
  // Junk mode falls back to the operator's PLATFORM_MODE_DEFAULT
  // ('production' in this harness), never poses as the stored junk.
  assert.equal(state.mode, 'production');
  assert.equal(state.testMessageLimit, 10);
  assert.equal(state.freeMessageLimit, 5);
  assert.equal(state.guestTokenCap, 20000);
  assert.equal(state.freeTokenCap, 50000);
  assert.equal(state.perMessageTokenCap, 25000);
  assert.equal(state.maxAccountsPerDevice, 3);
  assert.equal(state.modeChangedAt, null);
  assert.equal(state.modeChangedBy.length, 254);
  assert.equal(state.governor, null, 'junk governor reads as unset, not fabricated defaults');
  assert.equal(state.governorChangedAt, null);
  assert.equal(state.governorChangedBy, null);
  assert.ok(state.governorAudit.length <= 20, `audit ${state.governorAudit.length}`);
  for (const entry of state.governorAudit) {
    assert.ok(entry.at === null || !Number.isNaN(Date.parse(entry.at)));
    assert.ok(entry.by === null || (typeof entry.by === 'string' && entry.by.length <= 254));
    assert.ok(entry.before === null || typeof entry.before === 'object');
    assert.ok(entry.after === null || typeof entry.after === 'object');
  }
  assert.ok(state.admins.length <= 500, `admins ${state.admins.length}`);
  const emails = state.admins.map((a) => a.email);
  assert.equal(new Set(emails).size, emails.length, 'no duplicate admin rows');
  for (const a of state.admins) {
    assert.match(a.email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/);
    assert.ok(a.email.length <= 254 && a.email === a.email.toLowerCase());
    assert.ok(a.grantedBy === null || (typeof a.grantedBy === 'string' && a.grantedBy.length <= 254));
    assert.ok(a.grantedAt === null || !Number.isNaN(Date.parse(a.grantedAt)));
  }
  const helper = state.admins.find((a) => a.email === 'helper@example.com');
  assert.deepEqual(helper, { email: 'helper@example.com', grantedBy: null, grantedAt: null },
    'first (case-variant) row wins, junk grantedBy/date drop');
  assert.equal(isAdminEmail('helper@example.com'), true, 'case-variant stored grant still counts');
  assert.equal(isAdminEmail('../../etc/passwd'), false);
  assert.equal(new Set(grantedAdminEmails()).size, grantedAdminEmails().length);

  const res = await request.get('/v1/admin/platform').set(auth(admin.token));
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  assert.ok(res.body.admins.length <= 500, `rows ${res.body.admins.length}`);
  const rowEmails = res.body.admins.map((a) => a.email);
  assert.equal(new Set(rowEmails).size, rowEmails.length, 'owner duplicate never renders a removable second row');
  for (const row of res.body.admins) {
    assert.equal(typeof row.owner, 'boolean');
    assert.equal(typeof row.active, 'boolean');
    assert.ok(row.name === null || (typeof row.name === 'string' && row.name.length <= 60));
  }
  assert.equal(res.body.admins.find((a) => a.email === 'owner@example.com').owner, true);
  assert.equal(res.body.admins.find((a) => a.email === 'helper@example.com').name, null,
    'object account name never reaches the client');
  assert.equal(res.body.admins.find((a) => a.email === 'second@example.com').name.length, 60);
});

test('torn admins field does not wedge the whole platform state', async () => {
  await putState({ mode: 'test', testMessageLimit: 33, freeMessageLimit: 0, admins: 'not-an-array' });
  const state = publicState();
  assert.equal(state.mode, 'test');
  assert.equal(state.testMessageLimit, 33, 'fresh row applied despite torn admins');
  assert.equal(state.freeMessageLimit, 0);
  assert.deepEqual(state.admins, []);
  await putState({ mode: 'production', testMessageLimit: 1000, admins: [null, 42] });
  assert.equal(publicState().mode, 'production');
  assert.equal(publicState().testMessageLimit, 1000, 'boundary limit stays exact');
  assert.deepEqual(publicState().admins, []);
});

test('valid health payload keeps exact shape', async () => {
  const good = {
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
  assert.deepEqual(toPublicHealth(good), good);
  const older = { ...good, ai: { state: 'not_configured' }, queue: null, disk: null };
  assert.deepEqual(toPublicHealth(older), older, 'absent ai keys stay absent');

  const live = await serverHealth({ queue: { huntsRunning: 1, huntsQueued: 0, huntsFailed24h: 2, maxConcurrentHunts: 3 } });
  assert.deepEqual(live.queue, { huntsRunning: 1, huntsQueued: 0, huntsFailed24h: 2, maxConcurrentHunts: 3 });
  assert.equal(live.api.ok, true);
  assert.equal(live.db, 'up');
  assert.ok(!Number.isNaN(Date.parse(live.checkedAt)));
});

test('junk health never fabricates Running/Connected or reaches clients raw', () => {
  const view = toPublicHealth({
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
  assert.equal(view.db, null, 'junk db reads unknown, not down');
  assert.deepEqual(view.ai, { state: null, httpStatus: null, ms: null });
  assert.equal(view.host.cpus, null);
  assert.deepEqual(view.host.load, [0.5]);
  assert.deepEqual(view.container, { limitBytes: null, usedBytes: null });
  assert.deepEqual(view.disk, { totalBytes: null, freeBytes: null });
  assert.deepEqual(view.queue, { huntsRunning: null, huntsQueued: null, huntsFailed24h: null, maxConcurrentHunts: null });
  assert.deepEqual(view.restarts, { last24h: null, lastStartAt: null });
  assert.ok(view.recentErrors.length <= 10);
  assert.equal(view.recentErrors[0].message.length, 300);
  for (const junk of [null, undefined, 'x', 5, [], true]) {
    const empty = toPublicHealth(junk);
    assert.equal(empty.api, null);
    assert.equal(empty.db, null);
    assert.deepEqual(empty.recentErrors, []);
  }
});

test('junk queue, boots file and remembered errors coerce at source', async () => {
  const junkQueue = await serverHealth({
    queue: { huntsRunning: '3', huntsQueued: -1, huntsFailed24h: 1e30, maxConcurrentHunts: 2.5 },
  });
  assert.deepEqual(junkQueue.queue,
    { huntsRunning: null, huntsQueued: null, huntsFailed24h: null, maxConcurrentHunts: null });
  assert.equal((await serverHealth({ queue: 'junk' })).queue, null);

  // Torn boots file: junk entries and an unbounded recent-boot list.
  const bootsFile = path.join(config.DATA_DIR, 'system', 'boots.json');
  fs.mkdirSync(path.dirname(bootsFile), { recursive: true });
  const recent = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(bootsFile, JSON.stringify([
    ...Array.from({ length: 10000 }, () => recent), 123, { x: 1 }, 'not-a-date',
  ]));
  const health = await serverHealth();
  assert.ok(health.restarts.last24h <= 49, `last24h ${health.restarts.last24h} bounded by the 50-boot ring`);
  assert.equal(health.restarts.lastStartAt, recent, 'junk tail entries never pose as last start');

  // Remembered errors: only real bounded text is kept, never throws.
  rememberError({ x: 1 });
  rememberError({ toString() { throw new Error('boom'); } });
  rememberError('   ');
  rememberError(42);
  rememberError('y'.repeat(1000));
  const after = await serverHealth();
  assert.ok(after.recentErrors.length <= 10);
  for (const e of after.recentErrors) {
    assert.equal(typeof e.message, 'string');
    assert.ok(e.message.length >= 1 && e.message.length <= 300);
    assert.ok(!e.message.includes('[object'));
    assert.ok(!Number.isNaN(Date.parse(e.at)));
  }
  assert.equal(after.recentErrors[0].message.length, 300);

  const res = await request.get('/v1/admin/health').set(auth(admin.token));
  assert.equal(res.status, 200);
  assert.equal(res.body.api.ok, true);
  assert.ok(res.body.recentErrors.length <= 10);
});

test('teardown', async () => { await t.teardown(); });
