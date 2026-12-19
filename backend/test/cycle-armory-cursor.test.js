/**
 * Armory pagination must reach every row, exactly once.
 *
 * listPrograms/listReports loaded every synced program/report (scopes,
 * policy and summary included) to serve one page, and sorted by
 * updatedAt alone while the cursor key carried the _id — so rows
 * sharing an updatedAt (one platform sync stamps many rows in the same
 * millisecond) came back in index order (_id ascending within the tie)
 * and the cursor then re-found rows it had already served: pages
 * looped/repeated instead of walking the list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const { setup } = await import('./helpers/setup.js');
const t = await setup();
const { ArmoryProgram, ArmoryReport } = await import('../src/db/models/secrets.js');
const { listPrograms, listReports } = await import('../src/services/armory.js');

const oid = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));

async function pageThrough(fetchPage) {
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await fetchPage(cursor);
    seen.push(...page.items.map((i) => i.id));
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('pagination never ended (cursor looped)');
}

const program = (n, userId, extra = {}) => ({
  _id: oid(n),
  userId: new mongoose.Types.ObjectId(userId),
  platform: 'hackerone',
  platformProgramId: `prog-${n}`,
  handle: `prog-${n}`,
  name: `Program ${n}`,
  state: 'public',
  submissionState: 'open',
  scopes: [],
  policy: '',
  ...extra,
});

const report = (n, userId, extra = {}) => ({
  _id: oid(n),
  userId: new mongoose.Types.ObjectId(userId),
  platform: 'bugcrowd',
  platformReportId: `rep-${n}`,
  title: `Report ${n}`,
  state: 'new',
  severity: 'none',
  ...extra,
});

test('programs: same-updatedAt rows page exactly once', async () => {
  const account = await t.signup('Armory Pager');
  const at = new Date(Date.UTC(2026, 0, 1));
  // One sync stamps every row with the same updatedAt.
  const rows = Array.from({ length: 10 }, (_, i) => program(1000 + i, account.user.id, { createdAt: at, updatedAt: at }));
  await ArmoryProgram.collection.insertMany(rows);

  const filtered = await pageThrough((cursor) => listPrograms(account.user.id, { platform: 'hackerone', cursor, limit: '3' }));
  assert.equal(filtered.length, 10);
  assert.equal(new Set(filtered).size, 10, 'no tied program skipped or repeated');

  const unfiltered = await pageThrough((cursor) => listPrograms(account.user.id, { cursor, limit: '4' }));
  assert.equal(new Set(unfiltered).size, 10, 'unfiltered list pages exactly once too');
});

test('reports: same-updatedAt rows page exactly once, platform filter isolates', async () => {
  const account = await t.signup('Report Pager');
  const other = await t.signup('Report Other');
  const at = new Date(Date.UTC(2026, 1, 1));
  const rows = Array.from({ length: 9 }, (_, i) => report(2000 + i, account.user.id, { createdAt: at, updatedAt: at }));
  rows.push(report(2100, account.user.id, { platform: 'hackerone', createdAt: at, updatedAt: at }));
  rows.push(report(2101, other.user.id, { createdAt: at, updatedAt: at }));
  await ArmoryReport.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => listReports(account.user.id, { platform: 'bugcrowd', cursor, limit: '2' }));
  assert.equal(seen.length, 9);
  assert.equal(new Set(seen).size, 9, 'no tied report skipped or repeated');
});

test('legacy null/missing updatedAt rows page after dated rows, exactly once', async () => {
  const account = await t.signup('Legacy Armory');
  const base = Date.UTC(2026, 2, 1);
  const rows = [
    program(3001, account.user.id, { createdAt: new Date(base), updatedAt: new Date(base + 60_000) }),
    program(3002, account.user.id, { createdAt: new Date(base), updatedAt: new Date(base + 60_000) }),
    program(3003, account.user.id, { createdAt: new Date(base), updatedAt: null }),
    program(3004, account.user.id, { createdAt: new Date(base) }), // updatedAt missing
    program(3005, account.user.id, { createdAt: new Date(base), updatedAt: null }),
    program(3006, account.user.id, { createdAt: new Date(base), updatedAt: new Date(base) }),
  ];
  await ArmoryProgram.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => listPrograms(account.user.id, { platform: 'hackerone', cursor, limit: '2' }));
  assert.equal(seen.length, 6, 'every row reachable, dated and legacy alike');
  assert.equal(new Set(seen).size, 6, 'no row skipped or repeated');
  // Dated rows first (newest first), legacy null/missing rows last.
  assert.deepEqual(new Set(seen.slice(0, 3)), new Set([String(oid(3001)), String(oid(3002)), String(oid(3006))]));
  assert.deepEqual(new Set(seen.slice(3)), new Set([String(oid(3003)), String(oid(3004)), String(oid(3005))]));
});

test('junk cursor is a validation error, not a silent first page', async () => {
  const account = await t.signup('Armory Junk');
  await assert.rejects(listPrograms(account.user.id, { cursor: '!!!not-a-cursor!!!' }), /cursor/i);
  await assert.rejects(listReports(account.user.id, { cursor: Buffer.from('{"x":1}').toString('base64url') }), /cursor/i);
  // Well-formed base64 of a string that is not a `<date>|<id>` position.
  await assert.rejects(listPrograms(account.user.id, { cursor: Buffer.from(JSON.stringify('hello')).toString('base64url') }), /cursor/i);
  await assert.rejects(listReports(account.user.id, { cursor: Buffer.from(JSON.stringify('2026-01-01|not-an-id')).toString('base64url') }), /cursor/i);
});

test('empty list and exact page-size boundary hand out no cursor', async () => {
  const account = await t.signup('Armory Empty');
  assert.deepEqual(await listPrograms(account.user.id, {}), { items: [], nextCursor: null });
  assert.deepEqual(await listReports(account.user.id, {}), { items: [], nextCursor: null });

  const base = Date.UTC(2026, 3, 1);
  const rows = Array.from({ length: 5 }, (_, i) => report(4000 + i, account.user.id, {
    createdAt: new Date(base + i * 1000),
    updatedAt: new Date(base + i * 1000),
  }));
  await ArmoryReport.collection.insertMany(rows);
  const exact = await listReports(account.user.id, { limit: '5' });
  assert.equal(exact.items.length, 5);
  assert.equal(exact.nextCursor, null, 'exactly-full final page has no next page');
  assert.equal(exact.items[0].id, String(oid(4004)), 'newest first');
});

test('a long program list pages to the oldest row', async () => {
  const account = await t.signup('Armory Long');
  const base = Date.UTC(2026, 4, 1);
  const rows = Array.from({ length: 250 }, (_, i) => program(5000 + i, account.user.id, {
    createdAt: new Date(base + i * 1000),
    updatedAt: new Date(base + i * 1000),
  }));
  await ArmoryProgram.collection.insertMany(rows);

  const seen = await pageThrough((cursor) => listPrograms(account.user.id, { cursor, limit: '100' }));
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  assert.equal(seen[0], String(oid(5249)), 'newest first');
  assert.equal(seen.at(-1), String(oid(5000)), 'oldest last');
});

test('teardown', async () => {
  await t.teardown();
});
