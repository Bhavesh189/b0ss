// Cycle V (2026-12-17 night round 5): three pollers (admin health,
// scheduled list, War Room plan) kept hitting the API from hidden
// tabs; useAsync blanked its data on any reload error and could show
// the previous deps' data (another hunt) while the new load ran.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pollWhenVisible } from '../src/utils/polling.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (f) => readFileSync(path.join(src, f), 'utf8');

function fakeDoc(visibilityState) {
  const listeners = new Map();
  return {
    visibilityState,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
    fire: (name) => listeners.get(name)?.(),
    has: (name) => listeners.has(name),
  };
}

test('pollWhenVisible: hidden tab does no work, returning refreshes at once, cleanup detaches', () => {
  const doc = fakeDoc('hidden');
  let calls = 0;
  let tick = null;
  let cleared = null;
  const stop = pollWhenVisible(() => { calls += 1; }, 8000, {
    doc,
    setIntervalFn: (fn, ms) => { tick = fn; assert.equal(ms, 8000); return 42; },
    clearIntervalFn: (id) => { cleared = id; },
  });
  tick();
  assert.equal(calls, 0, 'hidden interval tick must not poll');
  doc.fire('visibilitychange');
  assert.equal(calls, 0, 'still hidden');
  doc.visibilityState = 'visible';
  doc.fire('visibilitychange');
  assert.equal(calls, 1, 'visible again refreshes immediately');
  tick();
  assert.equal(calls, 2);
  stop();
  assert.equal(cleared, 42);
  assert.equal(doc.has('visibilitychange'), false);
});

test('the three pollers use pollWhenVisible, not bare setInterval', () => {
  for (const f of [
    'features/admin/AdminPlatform.jsx',
    'features/avatarPanel/ScheduledList.jsx',
    'features/warroom/PlanPanel.jsx',
  ]) {
    const text = read(f);
    assert.match(text, /pollWhenVisible\(/, f);
    assert.doesNotMatch(text, /setInterval\(/, f);
  }
});

test('useAsync keeps same-loader data on reload error, drops previous-loader data', () => {
  const text = read('hooks/useAsync.js');
  assert.match(text, /dataOwner/);
  assert.match(text, /data: sameLoader \? current\.data : null/);
  assert.match(text, /data: dataOwner\.current === load \? current\.data : null/);
  assert.doesNotMatch(text, /setState\(\{ data: null, isLoading: false, error \}\)/);
});

// Cycle W: held shortcut keys auto-repeated toggles; Ctrl+Alt / IME
// composition could trigger shortcuts meant for text input.
import { matchesHotkey } from '../src/hooks/useHotkeys.js';

test('matchesHotkey: once per press, no Alt/IME/other-modifier matches', () => {
  const palette = { key: 'k', mod: true };
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true }, palette, false), true);
  assert.equal(matchesHotkey({ key: 'K', metaKey: true }, palette, true), true);
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true, repeat: true }, palette, false), false);
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true, altKey: true }, palette, false), false);
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true, isComposing: true }, palette, false), false);
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true, metaKey: true }, palette, false), false);
  assert.equal(matchesHotkey({ key: 'k' }, palette, false), false);
  assert.equal(matchesHotkey({ key: 'k', ctrlKey: true, shiftKey: true }, palette, false), false);
  assert.equal(matchesHotkey({}, palette, false), false);
  assert.equal(matchesHotkey(null, palette, false), false);
});

test('remaining pollers also refresh on return to the tab', () => {
  for (const f of ['features/admin/AdminAnalytics.jsx', 'layouts/NotificationsBell.jsx']) {
    const text = read(f);
    assert.match(text, /pollWhenVisible\(/, f);
    assert.doesNotMatch(text, /setInterval\(/, f);
  }
});
