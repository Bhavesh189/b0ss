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
  assert.equal(m.items.length, 3);
  assert.equal(m.items[2].turn, m.items[0].turn + 1);
  m = settleSteps(m, true);
  assert.equal(m.items.at(-1).status, 'error');
});

test('events without seq (local dev) still work; unlabeled statuses are ignored', () => {
  const m = run([{ type: 'status', state: 'thinking', label: '' }, { type: 'status', state: 'thinking', label: 'Reading your message' }, { type: 'status', state: 'recon', label: 'Checking the scope' }]);
  assert.deepEqual(m.items.map((s) => s.text), ['Reading your message', 'Checking the scope']);
});
