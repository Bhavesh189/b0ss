// Connect / Secure Vault cards live inside the chat thread, once per card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { placeCards, splitCards, threadCards } from '../src/features/chat/threadCards.js';

const msg = (id, at) => ({ type: 'message', key: id, message: { id, createdAt: at } });

test('only connect/vault cards, no duplicates by id, superseded ones hidden', () => {
  const cards = threadCards([
    { id: 'a', kind: 'connect', status: 'pending', createdAt: '2026-12-03T06:00:01Z' },
    { id: 'a', kind: 'connect', status: 'approved', createdAt: '2026-12-03T06:00:01Z' },
    { id: 'b', kind: 'connect', status: 'superseded', createdAt: '2026-12-03T06:00:02Z' },
    { id: 'c', kind: 'approval', status: 'pending', createdAt: '2026-12-03T06:00:03Z' },
    { id: 'd', kind: 'vault', status: 'pending', createdAt: '2026-12-03T06:00:00Z' },
  ]);
  assert.deepEqual(cards.map((c) => c.id), ['d', 'a']);
  assert.equal(cards[1].status, 'approved'); // the newest state wins
});

test('a card sits right after the message written before it', () => {
  const rows = [{ type: 'day', key: 'day' }, msg('u1', '2026-12-03T06:00:00Z'), msg('r1', '2026-12-03T06:00:05Z'), msg('u2', '2026-12-03T06:01:00Z')];
  const out = placeCards(rows, [{ id: 'k', createdAt: '2026-12-03T06:00:06Z' }]);
  assert.deepEqual(out.map((r) => r.key), ['day', 'u1', 'r1', 'card-k', 'u2']);
});

test('cards newer than every message go last; no cards = rows unchanged', () => {
  const rows = [msg('u1', '2026-12-03T06:00:00Z')];
  assert.equal(placeCards(rows, []), rows);
  assert.deepEqual(placeCards(rows, [{ id: 'k', createdAt: '2026-12-03T07:00:00Z' }]).map((r) => r.key), ['u1', 'card-k']);
});

test('open cards dock above the input, one per platform; answered ones stay in the thread', () => {
  const { docked, inThread } = splitCards([
    { id: 'h1', kind: 'connect', platform: 'hackerone', status: 'pending', createdAt: '1' },
    { id: 'h2', kind: 'connect', platform: 'HackerOne', status: 'pending', createdAt: '2' },
    { id: 'b1', kind: 'connect', platform: 'bugcrowd', status: 'pending', createdAt: '3' },
    { id: 'g1', kind: 'connect', platform: 'github', status: 'approved', createdAt: '4' },
    { id: 'v1', kind: 'vault', secretName: 'API_KEY', status: 'denied', createdAt: '5' },
  ]);
  assert.deepEqual(docked.map((c) => c.id), ['h2', 'b1']);
  assert.deepEqual(inThread.map((c) => c.id), ['g1', 'v1']);
});

test('r15: one history line per platform, none while it is asked again', () => {
  const c = (id, status, at) => ({ id, kind: 'connect', platform: 'hackerone', status, createdAt: at });
  const ignored = splitCards([c('1', 'ignored', '2026-12-03T10:00:00Z'), c('2', 'ignored', '2026-12-03T10:01:00Z'), c('3', 'ignored', '2026-12-03T10:02:00Z')]);
  assert.deepEqual(ignored.inThread.map((x) => x.id), ['3']);
  const again = splitCards([c('1', 'ignored', '2026-12-03T10:00:00Z'), c('4', 'pending', '2026-12-03T10:03:00Z')]);
  assert.deepEqual(again.docked.map((x) => x.id), ['4']);
  assert.deepEqual(again.inThread, []);
});
