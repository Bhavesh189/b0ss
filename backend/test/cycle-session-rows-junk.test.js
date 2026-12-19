/**
 * Non-stop cycle — backend session rows must read junk-safe at source.
 * The frontend Security panel coerces GET /me/sessions before render,
 * but listSessions still passed stored rows raw: device/location have
 * no schema maxlength, a torn lastActiveAt made toISOString() throw
 * and 500 the whole list, an object device could fail Mongoose
 * hydration for every row, and the list itself was unbounded (one row
 * per sign-in). Rows now coerce at the mapper (same caps/fallback the
 * panel enforces), the query reads lean and caps at 200 with the
 * current session always present, and valid rows keep exact shapes.
 * Zero confirmed bugs; no hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { signup } = t;
const mongoose = (await import('mongoose')).default;
const { Session } = await import('../src/db/models/account.js');
const { listSessions, toSessionRow } = await import('../src/services/accounts.js');

test.after(() => t.teardown());

const oid = () => new mongoose.Types.ObjectId();
const future = () => new Date(Date.now() + 86400_000);

async function seed(userId, rows) {
  await Session.collection.insertMany(rows.map((r) => ({
    _id: oid(), userId: new mongoose.Types.ObjectId(userId),
    revokedAt: null, expiresAt: future(), ...r,
  })));
}

test('listSessions: junk rows coerce, one torn row never 500s the list', async () => {
  const { user } = await signup('Session Junk');
  const now = Date.now();
  await seed(user.id, [
    { device: 'Chrome on Windows', location: 'Delhi, India', lastActiveAt: new Date(now - 1000) },
    { device: { evil: true }, location: ['x'], lastActiveAt: 'not-a-date' },
    { device: `Bad\u0000Device${'x'.repeat(5000)}`, location: 'y'.repeat(5000), lastActiveAt: new Date(now - 2000) },
    { lastActiveAt: new Date(now - 3000) }, // device/location missing entirely
    { device: '   ', location: '  ', lastActiveAt: null },
  ]);
  const rows = await listSessions(user.id, null);
  assert.equal(rows.length, 6); // 5 seeded + the signup session
  const byDevice = Object.fromEntries(rows.map((r) => [r.device, r]));
  assert.equal(byDevice['Chrome on Windows'].location, 'Delhi, India');
  assert.equal(byDevice['Chrome on Windows'].lastActiveAt, new Date(now - 1000).toISOString());
  assert.equal(byDevice['Chrome on Windows'].current, false);
  // Object device + junk date + array location: fallback device, nulls, no throw.
  const torn = rows.find((r) => r.lastActiveAt === null && r.device === 'Unknown device' && r.location === null);
  assert.ok(torn, 'torn row coerced to fallback');
  // Unbounded/control-char text capped like the panel (120).
  const long = rows.find((r) => r.device.startsWith('BadDevice'));
  assert.equal(long.device.length, 120);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(long.device));
  assert.equal(long.location.length, 120);
  // Missing/blank device reads as the schema default, blank location null.
  assert.ok(rows.filter((r) => r.device === 'Unknown device').length >= 3);
  assert.ok(rows.every((r) => typeof r.id === 'string' && /^[a-f0-9]{24}$/.test(r.id)));
});

test('listSessions: capped at 200, current session always present exactly once', async () => {
  const { user } = await signup('Session Cap');
  const now = Date.now();
  const rows = Array.from({ length: 205 }, (_, i) => ({
    device: `Device ${i}`, location: null, lastActiveAt: new Date(now - i * 1000),
  }));
  await seed(user.id, rows);
  const all = await Session.find({ userId: user.id }).sort({ lastActiveAt: 1 }).lean();
  const oldest = String(all[0]._id); // falls outside the newest-200 page
  const listed = await listSessions(user.id, oldest);
  assert.equal(listed.length, 200);
  assert.equal(listed.filter((r) => r.id === oldest).length, 1);
  assert.equal(listed.filter((r) => r.current).length, 1);
  assert.equal(listed.find((r) => r.current).id, oldest);
  // Without a current id the page is just the newest 200.
  const plain = await listSessions(user.id, null);
  assert.equal(plain.length, 200);
  assert.equal(plain[0].device, 'Device 0');
  assert.ok(plain.every((r) => r.current === false));
});

test('toSessionRow: valid row exact, junk never fabricates current', () => {
  const id = '0123456789abcdef01234567';
  const at = new Date('2026-12-19T00:00:00.000Z');
  assert.deepEqual(
    toSessionRow({ _id: id, device: 'Safari on iPhone', location: 'Mumbai', lastActiveAt: at }, id),
    { id, device: 'Safari on iPhone', location: 'Mumbai', lastActiveAt: at.toISOString(), current: true },
  );
  assert.deepEqual(
    toSessionRow({ _id: id, device: 42, location: {}, lastActiveAt: 'junk' }, 'ffffffffffffffffffffffff'),
    { id, device: 'Unknown device', location: null, lastActiveAt: null, current: false },
  );
  assert.equal(toSessionRow(null, null).current, false);
  assert.equal(toSessionRow({ _id: id, device: 'Chrome', lastActiveAt: at }, '').current, false);
  assert.equal(toSessionRow({ _id: id, device: 'Chrome', lastActiveAt: at }, undefined).current, false);
});
