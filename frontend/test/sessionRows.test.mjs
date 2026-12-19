import assert from 'node:assert/strict';
import test from 'node:test';
import { onlyCurrentSession, sessionRows, withoutSession } from '../src/features/settings/sessionRows.js';

const real = {
  id: '66f1a2b3c4d5e6f7a8b9c0d1',
  device: 'Chrome on Windows',
  location: 'Delhi, India',
  lastActiveAt: '2026-12-19T10:00:00.000Z',
  current: true,
};
const other = { ...real, id: '66f1a2b3c4d5e6f7a8b9c0d2', device: 'Safari on iPhone', current: false };

test('real sessions pass through with exact values', () => {
  const rows = sessionRows([real, other]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { ...real, canRevoke: false });
  assert.deepEqual(rows[1], { ...other, canRevoke: true });
});

test('junk payload never crashes and never fabricates this device', () => {
  assert.deepEqual(sessionRows(null), []);
  assert.deepEqual(sessionRows({ items: [real] }), []);
  assert.deepEqual(sessionRows('x'), []);
  const rows = sessionRows([null, 42, 'x', [], { id: real.id, device: { x: 1 }, location: ['a'], lastActiveAt: 'junk', current: 'true' }]);
  assert.equal(rows.length, 5);
  const torn = rows[4];
  assert.equal(torn.device, 'Unknown device');
  assert.equal(torn.location, null);
  assert.equal(torn.lastActiveAt, null);
  assert.equal(torn.current, false);
  assert.equal(torn.canRevoke, true);
});

test('only a route-shaped id can revoke; duplicates keep the first row', () => {
  const rows = sessionRows([
    { ...other, id: '../../admin' },
    { ...other, id: 'ZZZZ' },
    other,
    { ...other, device: 'Duplicate row' },
  ]);
  assert.equal(rows[0].id, null);
  assert.equal(rows[0].canRevoke, false);
  assert.equal(rows[1].canRevoke, false);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].device, 'Safari on iPhone');
});

test('at most one current session; later current claims stay revocable', () => {
  const rows = sessionRows([real, { ...other, current: true }]);
  assert.equal(rows[0].current, true);
  assert.equal(rows[1].current, false);
  assert.equal(rows[1].canRevoke, true);
});

test('text and list are bounded', () => {
  const rows = sessionRows(Array.from({ length: 500 }, (_, i) => ({
    id: String(i).padStart(24, '0'),
    device: 'd'.repeat(5000),
    location: 'l'.repeat(5000),
    current: false,
  })));
  assert.equal(rows.length, 200);
  assert.ok(rows[0].device.length <= 120);
  assert.ok(rows[0].location.length <= 120);
});

test('folds survive a junk cached list', () => {
  assert.deepEqual(withoutSession(null, real.id), []);
  assert.deepEqual(onlyCurrentSession('junk'), []);
  assert.deepEqual(withoutSession([real, other], other.id).map((r) => r.id), [real.id]);
  assert.deepEqual(onlyCurrentSession([real, other]).map((r) => r.id), [real.id]);
});
