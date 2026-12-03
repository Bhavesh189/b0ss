// B0SS calling the user: incoming-call state across tabs, expiry, one ringtone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeRing, claimRingtone, nextRings, ringSecondsLeft } from '../src/features/ring/ringState.js';

const NOW = Date.parse('2026-12-03T13:30:00Z');
const ring = (id, inSec = 30) => ({ id, chatId: 'chat_1', reason: 'Found a bug', status: 'ringing', expiresAt: new Date(NOW + inSec * 1000).toISOString() });

test('a live ring shows; the same ring twice is not stacked; ended anywhere stops it here', () => {
  let rings = nextRings([], { type: 'call_ringing', data: { call: ring('ring_a') } }, NOW);
  assert.equal(activeRing(rings, NOW).id, 'ring_a');
  rings = nextRings(rings, { type: 'call_ringing', data: { call: ring('ring_a') } }, NOW);
  assert.equal(rings.length, 1);
  rings = nextRings(rings, { type: 'call_ring_ended', data: { id: 'ring_a', status: 'answered' } }, NOW);
  assert.equal(activeRing(rings, NOW), null);
});

test('expired rings never show (missed) and drop out on the next tick', () => {
  assert.deepEqual(nextRings([], { type: 'call_ringing', data: { call: ring('old', -1) } }, NOW), []);
  const rings = nextRings([], { type: 'call_ringing', data: { call: ring('r', 5) } }, NOW);
  assert.equal(ringSecondsLeft(activeRing(rings, NOW), NOW), 5);
  assert.deepEqual(nextRings(rings, null, NOW + 6000), []);
});

test('a fresh GET /rings (tab opened from a push) replaces the list with live ringing calls only', () => {
  const items = [ring('x'), { ...ring('y'), status: 'answered' }, ring('z', -3)];
  assert.deepEqual(nextRings([ring('stale')], { type: 'rings', items }, NOW).map((r) => r.id), ['x']);
});

test('only one tab plays the ringtone; a stale claim is taken over', () => {
  const m = new Map();
  const storage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  assert.equal(claimRingtone('ring_a', 'tab1', storage, NOW), true);
  assert.equal(claimRingtone('ring_a', 'tab2', storage, NOW + 500), false, 'second tab: visual only');
  assert.equal(claimRingtone('ring_a', 'tab1', storage, NOW + 1000), true, 'the owner keeps it');
  assert.equal(claimRingtone('ring_a', 'tab2', storage, NOW + 9000), true, 'owner gone: taken over');
  assert.equal(claimRingtone('ring_b', 'tab1', storage, NOW + 9100), true, 'a new ring: claimed again');
  assert.equal(claimRingtone('ring_c', 'tab1', { getItem() { throw new Error('x'); } }, NOW), true, 'no storage: ring here');
});
