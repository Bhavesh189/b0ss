// Connect / Secure Vault cards live inside the chat thread, once per card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { placeCards, threadCards } from '../src/features/chat/threadCards.js';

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
