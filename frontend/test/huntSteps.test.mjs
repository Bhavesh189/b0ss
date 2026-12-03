// The avatar panel's step cards: same rules as the server (huntSteps.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPLY_STEP, emptySteps, reduceSteps, settleSteps, stepsFromServer } from '../src/features/avatar/huntSteps.js';

const run = (events, model = emptySteps('c1')) => events.reduce(reduceSteps, model);

test('live: each step a card, previous one done, reply step, done settles', () => {
  let m = run([
    { type: 'user_message', seq: 1 },
    { type: 'status', seq: 2, state: 'recon', label: 'Recon on example.com' },
    { type: 'status', seq: 3, state: 'recon', label: 'Recon on example.com' },
    { type: 'status', seq: 4, state: 'scanning', label: 'Scanning ports on example.com' },
  ]);
  assert.deepEqual(m.items.map((s) => [s.text, s.status]), [['Recon on example.com', 'done'], ['Scanning ports on example.com', 'active']]);
  m = run([{ type: 'delta', seq: 5, text: 'a' }, { type: 'delta', seq: 6, text: 'b' }, { type: 'status', seq: 7, state: 'idle' }, { type: 'done', seq: 8 }], m);
  assert.deepEqual(m.items.map((s) => [s.text, s.status]), [['Recon on example.com', 'done'], ['Scanning ports on example.com', 'done'], [REPLY_STEP, 'done']]);
});

test('reload: server steps + replayed events never duplicate; next turn stacks below', () => {
  const saved = { running: true, items: [{ id: 's2', seq: 2, turn: 1, text: 'Recon on a.com', status: 'active' }] };
  let m = stepsFromServer('c1', saved, 2);
  m = run([{ type: 'status', seq: 2, state: 'recon', label: 'Recon on a.com' }, { type: 'status', seq: 3, state: 'scanning', label: 'Fuzzing a.com' }, { type: 'error', seq: 4, error: { code: 'cancelled' } }], m);
  assert.deepEqual(m.items.map((s) => [s.text, s.status]), [['Recon on a.com', 'done'], ['Fuzzing a.com', 'stopped']]);
  m = run([{ type: 'user_message', seq: 5 }, { type: 'status', seq: 6, state: 'recon', label: 'Recon on a.com' }], m);
  // the repeated step moves to the end of the list instead of a second card
  assert.deepEqual(m.items.map((s) => [s.text, s.status]), [['Fuzzing a.com', 'stopped'], ['Recon on a.com', 'active']]);
  assert.equal(m.items[1].turn, m.items[0].turn + 1);
  m = settleSteps(m, true);
  assert.equal(m.items.at(-1).status, 'error');
});

test('events without seq (local dev) still work; unlabeled statuses are ignored', () => {
  const m = run([{ type: 'status', state: 'thinking', label: '' }, { type: 'status', state: 'thinking', label: 'Reading your message' }, { type: 'status', state: 'recon', label: 'Checking the scope' }]);
  assert.deepEqual(m.items.map((s) => s.text), ['Reading your message', 'Checking the scope']);
});

test('queue: "Queued — position N" is one card that counts down, then the hunt takes over', () => {
  let m = emptySteps('c1');
  m = reduceSteps(m, { seq: 1, type: 'user_message' });
  m = reduceSteps(m, { seq: 2, type: 'status', state: 'queued', action: 'queue', label: 'Queued — position 3', queue: { position: 3, ahead: 2 } });
  m = reduceSteps(m, { seq: 3, type: 'status', state: 'queued', action: 'queue', label: 'Queued — position 2', queue: { position: 2, ahead: 1 } });
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].text, 'Queued — position 2');
  assert.deepEqual(m.items[0].queue, { position: 2, ahead: 1 });
  assert.equal(m.items[0].status, 'active');
  m = reduceSteps(m, { seq: 4, type: 'status', state: 'thinking', action: 'think', label: 'Hunting on example.com' });
  assert.equal(m.items.length, 2);
  assert.equal(m.items[0].status, 'done');
  assert.equal(m.items[1].action, 'think');
  // After a reload the server list keeps the queue card's action + position
  const r = stepsFromServer('c1', { items: [{ id: 's2', seq: 2, turn: 1, text: 'Queued — position 1', state: 'queued', status: 'active', action: 'queue', queue: { position: 1, ahead: 0 } }], running: true }, 2);
  assert.equal(r.items[0].action, 'queue');
  assert.equal(r.items[0].queue.position, 1);
});

test('two "hi"s: folded message joins the turn, waiting ends it, nothing shows twice', () => {
  let m = emptySteps('c1');
  m = run([
    { seq: 1, type: 'user_message' },
    { seq: 2, type: 'status', state: 'thinking', label: 'Thinking…' },
    { seq: 3, type: 'user_message', folded: true },
    { seq: 4, type: 'delta', text: 'Hi' },
    { seq: 5, type: 'status', state: 'thinking', action: 'request_platform_connect', label: 'Needs HackerOne connected' },
    { seq: 6, type: 'waiting' },
  ], m);
  assert.deepEqual(m.items.map((s) => [s.text, s.status]), [['Thinking…', 'done'], ['Writing the reply', 'done'], ['Needs HackerOne connected', 'done']]);
  assert.equal(m.turnEnded, true);
  // a later turn repeating the same steps does not stack a second copy
  m = run([{ seq: 7, type: 'user_message' }, { seq: 8, type: 'status', state: 'thinking', label: 'Thinking…' }, { seq: 9, type: 'delta', text: 'x' }, { seq: 10, type: 'status', state: 'thinking', label: 'Needs HackerOne connected' }, { seq: 11, type: 'done' }], m);
  assert.deepEqual(m.items.map((s) => s.text), ['Thinking…', 'Writing the reply', 'Needs HackerOne connected']);
});

import { visibleSteps } from '../src/features/avatar/huntSteps.js';

test('r15: the panel shows the latest turn only, each step once', () => {
  const items = [
    { id: 'a', turn: 1, text: 'Thinking…', status: 'done' },
    { id: 'b', turn: 1, text: 'Needs HackerOne connected', status: 'stopped' },
    { id: 'c', turn: 2, text: 'Needs HackerOne connected', status: 'stopped' },
    { id: 'd', turn: 2, text: 'Needs HackerOne connected', status: 'stopped' },
    { id: 'e', turn: 2, text: 'Writing the reply', status: 'active' },
  ];
  assert.deepEqual(visibleSteps(items).map((s) => s.id), ['d', 'e']);
  assert.deepEqual(visibleSteps([]), []);
});
