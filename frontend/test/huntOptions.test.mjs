// Cycle 25 (held frontend): hunt options panel pure helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  groupActions, simpleActionBody, findingActions, recoverySummary, runnableActions,
} from '../src/features/chat/huntOptions.js';

test('groupActions splits server-derived availability, drops junk', () => {
  const { available, unavailable } = groupActions([
    { id: 'retry-blocked', label: 'Retry', available: true },
    { id: 'pause-hunt', label: 'Pause', available: false, reason: 'not running' },
    { label: 'no id' },
    null,
  ]);
  assert.deepEqual(available.map((a) => a.id), ['retry-blocked']);
  assert.deepEqual(unavailable.map((a) => a.id), ['pause-hunt']);
});

test('simpleActionBody: one-tap only, forms return null', () => {
  assert.deepEqual(simpleActionBody({ id: 'retry-blocked' }), {});
  assert.deepEqual(simpleActionBody({ id: 'export-report-bundle' }), {});
  assert.equal(simpleActionBody({ id: 'dismiss-lead' }), null);
  assert.equal(simpleActionBody({ id: 'scope-edit-next-hunt' }), null);
  assert.deepEqual(
    simpleActionBody({ id: 'reoffer-connect', platforms: ['bugcrowd'] }),
    { platform: 'bugcrowd' },
  );
  assert.equal(simpleActionBody({ id: 'reoffer-connect', platforms: ['a', 'b'] }), null);
});

test('findingActions + recoverySummary', () => {
  assert.deepEqual(
    findingActions({ id: 'rerun-blind', findingIds: ['f1', 'f2'] }),
    [{ findingId: 'f1', body: { findingId: 'f1' } }, { findingId: 'f2', body: { findingId: 'f2' } }],
  );
  assert.deepEqual(findingActions({ id: 'pause-hunt', findingIds: ['f1'] }), []);
  assert.deepEqual(
    recoverySummary({ quarantined: 2, items: [{ restorable: true }, { restorable: false }] }),
    { quarantined: 2, restorable: 1, needsDiscard: 1 },
  );
});

test('Cycle Q: reopen-vault-gate renders; strip counts only tappable', () => {
  assert.deepEqual(simpleActionBody({ id: 'reopen-vault-gate' }), {});
  const actions = [
    { id: 'pause-hunt', label: 'Pause', available: true },
    { id: 'dismiss-lead', label: 'Dismiss lead', available: true },
    { id: 'filter-findings-class', label: 'Filter', available: true },
    { id: 'rerun-blind', label: 'Blind', available: true, findingIds: ['f1'] },
    { id: 'stop-hunt', label: 'Stop', available: false },
  ];
  assert.deepEqual(runnableActions(actions).map((a) => a.id), ['pause-hunt', 'rerun-blind']);
});
