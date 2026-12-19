/**
 * stepsFromEvents folds the whole hunt event log (readEvents returns up
 * to 4 MB of JSONL, tens of thousands of events) on every steps request.
 * The dedupe used to scan + splice the whole step list per new label, so
 * a long hunt with 20k distinct status labels blocked the event loop
 * for ~1.7 s. It must stay linear, and a torn/junk line in the log
 * (null, a bare string) must not crash the steps screen.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { stepsFromEvents, REPLY_STEP } from '../src/services/huntSteps.js';

const ev = (seq, type, data = {}) => ({ seq, type, data, at: `2026-12-19T00:00:00Z` });
const status = (seq, label, extra = {}) => ev(seq, 'status', { state: 'recon', label, ...extra });

test('20k distinct labels fold fast and keep only the last max', () => {
  const events = [ev(1, 'user_message')];
  for (let i = 0; i < 20000; i += 1) events.push(status(i + 2, `Probing https://target.example/path/${i}`));
  const started = Date.now();
  const { items, running } = stepsFromEvents(events);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `fold took ${elapsed}ms`);
  assert.equal(items.length, 200);
  assert.equal(items.at(-1).text, 'Probing https://target.example/path/19999');
  assert.equal(items.at(-1).status, 'active');
  assert.equal(running, true);
});

test('dedupe still moves a repeated finished step to the end, once', () => {
  const { items } = stepsFromEvents([
    ev(1, 'user_message'), status(2, 'A'), status(3, 'B'), ev(4, 'done'),
    ev(5, 'user_message'), status(6, 'A'), ev(7, 'delta', { text: 'hi' }), ev(8, 'done'),
  ]);
  assert.deepEqual(items.map((s) => [s.turn, s.text, s.status]), [
    [1, 'B', 'done'],
    [2, 'A', 'done'],
    [2, REPLY_STEP, 'done'],
  ]);
});

test('queue card rewrites in place and never duplicates an earlier card', () => {
  const { items } = stepsFromEvents([
    ev(1, 'user_message'), status(2, 'Queued — position 1'), ev(3, 'done'),
    ev(4, 'user_message'),
    status(5, 'Queued — position 3', { action: 'queue', queue: { position: 3, ahead: 2 } }),
    status(6, 'Queued — position 1', { action: 'queue', queue: { position: 1, ahead: 0 } }),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].text, 'Queued — position 1');
  assert.deepEqual(items[0].queue, { position: 1, ahead: 0 });
});

test('junk events and junk max never crash or unbound the list', () => {
  assert.deepEqual(stepsFromEvents(null), { items: [], running: false });
  assert.deepEqual(stepsFromEvents('junk'), { items: [], running: false });
  const mixed = stepsFromEvents([null, 42, 'x', {}, ev(1, 'status', null), status(2, 'Recon'), null, ev(3, 'done')]);
  assert.deepEqual(mixed.items.map((s) => s.text), ['Recon']);
  const many = Array.from({ length: 50 }, (_, i) => status(i + 1, `S${i}`));
  assert.equal(stepsFromEvents(many, { max: NaN }).items.length, 50);
  assert.equal(stepsFromEvents(many, { max: -5 }).items.length, 50);
  assert.equal(stepsFromEvents(many, { max: 0 }).items.length, 0);
});

test('label, state and action are capped to card-sized text', () => {
  const { items } = stepsFromEvents([
    ev(1, 'status', { state: 'x'.repeat(5000), label: 'L'.repeat(5000), action: 'a'.repeat(5000) }),
  ]);
  assert.ok(items[0].text.length <= 300, `text ${items[0].text.length}`);
  assert.ok(items[0].state.length <= 64, `state ${items[0].state.length}`);
  assert.ok(items[0].action.length <= 64, `action ${items[0].action.length}`);
});
