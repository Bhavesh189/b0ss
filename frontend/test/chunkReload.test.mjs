// npm test  — regression test for the Search / Ctrl+K blank-screen bug
import assert from 'node:assert/strict';
import test from 'node:test';
import { importWithRecovery, isChunkLoadError, reloadForNewVersion } from '../src/utils/chunkReload.js';

const memoryStorage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};
const staleChunk = () => new TypeError('Failed to fetch dynamically imported module: https://hackwithai.xyz/assets/CommandPalette-DZ2SB9fH.js');

test('recognises stale-chunk errors from Chrome, Safari and Firefox', () => {
  assert.ok(isChunkLoadError(staleChunk()));
  assert.ok(isChunkLoadError(new TypeError('Importing a module script failed.')));
  assert.ok(isChunkLoadError(new TypeError('error loading dynamically imported module')));
  assert.ok(!isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'map')")));
  assert.ok(!isChunkLoadError(null));
});

test('reloads once, then refuses inside the cooldown (no reload loop)', () => {
  const storage = memoryStorage();
  let reloads = 0;
  const reload = () => reloads++;
  assert.equal(reloadForNewVersion({ storage, now: 1_000, reload }), true);
  assert.equal(reloadForNewVersion({ storage, now: 5_000, reload }), false);
  assert.equal(reloadForNewVersion({ storage, now: 60_000, reload }), true);
  assert.equal(reloads, 2);
});

test('a stale chunk triggers a reload and never rejects (no blank screen)', async () => {
  let reloads = 0;
  const pending = importWithRecovery(() => Promise.reject(staleChunk()), { storage: memoryStorage(), now: 1, reload: () => reloads++ });
  const outcome = await Promise.race([pending.then(() => 'resolved', () => 'rejected'), new Promise((r) => setTimeout(() => r('pending'), 50))]);
  assert.equal(outcome, 'pending');
  assert.equal(reloads, 1);
});

test('a network blip is retried once and then loads normally', async () => {
  let calls = 0;
  const mod = await importWithRecovery(() => (++calls === 1 ? Promise.reject(staleChunk()) : Promise.resolve({ default: 'ok' })), {
    storage: memoryStorage(),
    reload: () => assert.fail('should not reload'),
  });
  assert.equal(mod.default, 'ok');
  assert.equal(calls, 2);
});

test('other import errors still surface', async () => {
  await assert.rejects(importWithRecovery(() => Promise.reject(new SyntaxError('Unexpected token')), { storage: memoryStorage(), reload: () => {} }), SyntaxError);
});

test('throwing storage never blocks or replaces the recovery reload', () => {
  let reloads = 0;
  const reload = () => reloads++;
  const setThrows = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded'); } };
  assert.equal(reloadForNewVersion({ storage: setThrows, now: 1_000_000, reload }), true);
  const getThrows = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => {} };
  // In-page stamp from the reload above still enforces the cooldown.
  assert.equal(reloadForNewVersion({ storage: getThrows, now: 1_005_000, reload }), false);
  assert.equal(reloadForNewVersion({ storage: getThrows, now: 1_060_000, reload }), true);
  assert.equal(reloads, 2);
});

test('no storage at all still has a loop guard on the page', () => {
  let reloads = 0;
  const reload = () => reloads++;
  assert.equal(reloadForNewVersion({ storage: null, now: 2_000_000, reload }), true);
  assert.equal(reloadForNewVersion({ storage: null, now: 2_001_000, reload }), false);
  assert.equal(reloadForNewVersion({ storage: null, now: 2_002_000, reload }), false);
  assert.equal(reloads, 1);
});

test('junk or future stamps do not disable recovery', () => {
  let reloads = 0;
  const reload = () => reloads++;
  const junk = { getItem: () => 'not-a-time', setItem: () => {} };
  assert.equal(reloadForNewVersion({ storage: junk, now: 3_000_000, reload }), true);
  const future = { getItem: () => String(3_000_000 + 86_400_000), setItem: () => {} };
  assert.equal(reloadForNewVersion({ storage: future, now: 3_060_000, reload }), true);
  assert.equal(reloads, 2);
});
