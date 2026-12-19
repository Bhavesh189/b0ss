// Polling bounds: a slow poll must not overlap itself. Before this,
// interval ticks (and the return-to-tab refresh) fired fn() again while
// the previous request was still in flight — overlapping replies could
// land out of order and show stale data last, every tick added load to
// the 1 GB server, a rejecting fn produced an unhandled rejection per
// interval, and a sync throw escaped the tick. useAsync.reload also
// returned undefined, so pollers passing it could not see a run in
// flight at all, and a loader throwing synchronously left isLoading
// stuck true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pollWhenVisible } from '../src/utils/polling.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (f) => readFileSync(path.join(src, f), 'utf8');

function harness(visibilityState = 'visible') {
  const listeners = new Map();
  const doc = {
    visibilityState,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
    fire: (name) => listeners.get(name)?.(),
  };
  let tick = null;
  let cleared = null;
  const opts = {
    doc,
    setIntervalFn: (fn) => { tick = fn; return 7; },
    clearIntervalFn: (id) => { cleared = id; },
  };
  return { doc, opts, tick: () => tick(), cleared: () => cleared };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('slow poll: ticks and tab-return during a run are dropped, not overlapped or queued', async () => {
  const h = harness();
  let calls = 0;
  let release;
  const stop = pollWhenVisible(() => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  }, 1000, h.opts);
  h.tick();
  h.tick();
  h.tick();
  h.doc.fire('visibilitychange'); // return-to-tab refresh mid-run
  assert.equal(calls, 1, 'exactly one run in flight');
  release();
  await settle();
  assert.equal(calls, 1, 'dropped ticks are not replayed after settle');
  h.tick();
  assert.equal(calls, 2, 'next tick after settle polls again');
  release();
  await settle();
  stop();
});

test('rejecting poll: no unhandled rejection, polling continues next tick', async () => {
  const h = harness();
  let calls = 0;
  const stop = pollWhenVisible(() => {
    calls += 1;
    return Promise.reject(new Error('server down'));
  }, 1000, h.opts);
  h.tick();
  await settle();
  h.tick();
  await settle();
  assert.equal(calls, 2, 'a failed run does not wedge the poller');
  stop();
});

test('sync-throwing poll: tick does not throw, next tick retries', () => {
  const h = harness();
  let calls = 0;
  const stop = pollWhenVisible(() => {
    calls += 1;
    if (calls === 1) throw new Error('sync boom');
    return undefined;
  }, 1000, h.opts);
  assert.doesNotThrow(() => h.tick());
  h.tick();
  assert.equal(calls, 2);
  stop();
});

test('sync (non-promise) poll: every tick runs, nothing is held back', () => {
  const h = harness();
  let calls = 0;
  const stop = pollWhenVisible(() => { calls += 1; }, 1000, h.opts);
  h.tick(); h.tick(); h.tick();
  assert.equal(calls, 3);
  stop();
});

test('thenable (not a real Promise) still counts as in flight', async () => {
  const h = harness();
  let calls = 0;
  let release;
  const stop = pollWhenVisible(() => {
    calls += 1;
    return { then: (onOk) => { release = onOk; } };
  }, 1000, h.opts);
  h.tick();
  h.tick();
  assert.equal(calls, 1);
  await settle(); // Promise.resolve assimilates the thenable async
  release();
  await settle();
  h.tick();
  assert.equal(calls, 2);
  stop();
});

test('hidden tab still does no work, even with nothing in flight', async () => {
  const h = harness('hidden');
  let calls = 0;
  const stop = pollWhenVisible(async () => { calls += 1; }, 1000, h.opts);
  h.tick();
  h.doc.fire('visibilitychange');
  assert.equal(calls, 0);
  h.doc.visibilityState = 'visible';
  h.doc.fire('visibilitychange');
  assert.equal(calls, 1, 'returning refreshes at once');
  await settle();
  stop();
});

test('cleanup: interval cleared, listener detached, late tick is a no-op', async () => {
  const h = harness();
  let calls = 0;
  let release;
  const stop = pollWhenVisible(() => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  }, 1000, h.opts);
  h.tick();
  stop();
  assert.equal(h.cleared(), 7);
  release();
  await settle();
  h.tick(); // a tick already queued when cleanup ran
  h.doc.fire('visibilitychange');
  assert.equal(calls, 1, 'no polling after cleanup');
});

test('useAsync.reload returns its run and routes sync loader throws to error state', () => {
  const text = read('hooks/useAsync.js');
  assert.match(text, /return Promise\.resolve\(result\)/);
  assert.match(text, /result = Promise\.reject\(error\)/);
  assert.doesNotMatch(text, /^\s+load\(\)\s*$/m, 'bare load() chain is gone');
});
