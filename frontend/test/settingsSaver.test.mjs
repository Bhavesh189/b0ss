// Settings saver (2026-12-19 frontend cycle): a settings change lived in
// a ref behind a 400 ms debounce and nothing flushed it on tab close /
// hide, so flipping the theme and closing the tab inside the window lost
// the change server-side and the next load reverted it. The saver now
// flushes on demand (pagehide, keepalive) exactly once per batch, reads
// canSave at flush time, and keeps in-flight keys "pending" so a
// settings_changed echo cannot overwrite an unconfirmed local change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsSaver } from '../src/context/settingsSaver.js';

function fakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => timers.delete(id),
    fireAll() {
      const due = [...timers.values()];
      timers.clear();
      due.forEach(({ fn }) => fn());
    },
    get size() {
      return timers.size;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

test('rapid changes coalesce into one debounced save with the latest values', async () => {
  const timers = fakeTimers();
  const saves = [];
  const saver = createSettingsSaver({ save: (changes, opts) => saves.push([changes, opts]), ...timers });
  saver.queue('theme', 'dark');
  saver.queue('theme', 'light');
  saver.queue('fontSize', 'large');
  assert.equal(timers.size, 1, 'timer re-arms instead of stacking');
  assert.deepEqual(saves, [], 'nothing sent before the debounce fires');
  timers.fireAll();
  assert.deepEqual(saves, [[{ theme: 'light', fontSize: 'large' }, { keepalive: false }]]);
});

test('pagehide flush sends once with keepalive; the timer and a second flush cannot resend', () => {
  const timers = fakeTimers();
  const saves = [];
  const saver = createSettingsSaver({ save: (changes, opts) => saves.push([changes, opts]), ...timers });
  saver.queue('colorTheme', 'blue');
  assert.equal(saver.flush({ keepalive: true }), true);
  assert.equal(saver.flush({ keepalive: true }), false, 'second pagehide is a no-op');
  timers.fireAll();
  assert.deepEqual(saves, [[{ colorTheme: 'blue' }, { keepalive: true }]]);
});

test('canSave is read at flush time: queued while loading, saved once signed in; dropped signed out', () => {
  const timers = fakeTimers();
  const saves = [];
  let signedIn = false;
  const saver = createSettingsSaver({
    save: (changes) => saves.push(changes),
    canSave: () => signedIn,
    ...timers,
  });
  saver.queue('theme', 'dark'); // auth still loading when queued
  signedIn = true;
  timers.fireAll();
  assert.deepEqual(saves, [{ theme: 'dark' }]);

  saver.queue('theme', 'light');
  signedIn = false; // signed out before the flush: local-only, never sent
  assert.equal(saver.flush({ keepalive: true }), false);
  assert.deepEqual(saves, [{ theme: 'dark' }]);
  assert.deepEqual(saver.pendingKeys(), [], 'dropped batch does not linger as pending');
});

test('in-flight keys stay pending until the server confirms, then free up', async () => {
  const timers = fakeTimers();
  const gate = deferred();
  const saver = createSettingsSaver({ save: () => gate.promise, ...timers });
  saver.queue('theme', 'dark');
  saver.flush();
  assert.deepEqual(saver.pendingKeys(), ['theme'], 'echo merge must not overwrite this yet');
  saver.queue('fontSize', 'small');
  assert.deepEqual(new Set(saver.pendingKeys()), new Set(['theme', 'fontSize']));
  gate.resolve({});
  await tick();
  assert.deepEqual(saver.pendingKeys(), ['fontSize'], 'confirmed key frees, queued key stays');
});

test('a failed save reports once, frees its keys, and never throws into the caller', async () => {
  const timers = fakeTimers();
  const errors = [];
  const saver = createSettingsSaver({
    save: () => Promise.reject(new Error('offline')),
    onError: (error) => errors.push(error.message),
    ...timers,
  });
  saver.queue('theme', 'dark');
  assert.equal(saver.flush({ keepalive: true }), true);
  await tick();
  assert.deepEqual(errors, ['offline']);
  assert.deepEqual(saver.pendingKeys(), []);

  // Synchronous throw from save, and a throwing onError, are both contained.
  const saver2 = createSettingsSaver({
    save: () => { throw new Error('sync boom'); },
    onError: () => { throw new Error('handler boom'); },
    ...fakeTimers(),
  });
  saver2.queue('theme', 'light');
  assert.equal(saver2.flush(), true);
  assert.deepEqual(saver2.pendingKeys(), []);
});

test('dispose drops the queue and timer; later queue/flush are no-ops', () => {
  const timers = fakeTimers();
  const saves = [];
  const saver = createSettingsSaver({ save: (changes) => saves.push(changes), ...timers });
  saver.queue('theme', 'dark');
  saver.dispose();
  timers.fireAll();
  saver.queue('theme', 'light');
  assert.equal(saver.flush({ keepalive: true }), false);
  assert.deepEqual(saves, []);
});

test('empty flush is a harmless no-op', () => {
  const saver = createSettingsSaver({ save: () => { throw new Error('must not be called'); }, ...fakeTimers() });
  assert.equal(saver.flush(), false);
  assert.equal(saver.flush({ keepalive: true }), false);
});
