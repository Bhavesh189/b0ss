// Cycle 22: per-user B0SS avatar change — pure display logic.
// The name is always B0SS; only the avatar changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSISTANT_NAME, CHANGE_AVATAR_DRAFT, avatarDisplay, generationNote, latestOptions, optionLabel,
} from '../src/features/avatar/avatarChangeLogic.js';

test('change-avatar draft and immutable name', () => {
  assert.equal(CHANGE_AVATAR_DRAFT, 'Change avatar to ');
  assert.equal(ASSISTANT_NAME, 'B0SS');
  assert.equal(avatarDisplay(null).name, 'B0SS');
  assert.equal(avatarDisplay({ name: 'Jarvis', active: null }).name, 'B0SS');
});

test('display: default bot vs custom image', () => {
  assert.deepEqual(avatarDisplay(null), {
    kind: 'default', name: 'B0SS', imageUrl: null, hash: null, animated: true, source: 'default',
  });
  const custom = avatarDisplay({
    active: { imageUrl: '/avatar/image?v=abc', hash: 'abc123', animated: false, source: 'uploaded' },
  });
  assert.equal(custom.kind, 'custom');
  assert.equal(custom.imageUrl, '/avatar/image?v=abc');
  assert.equal(custom.animated, false, 'custom still is labelled, bot scenes not faked');
});

test('latest options: newest set only, pick order', () => {
  const state = {
    options: [
      { id: 'a', setId: 's1', index: 1 },
      { id: 'b', setId: 's2', index: 2 },
      { id: 'c', setId: 's2', index: 1 },
    ],
  };
  assert.deepEqual(latestOptions(state).map((o) => o.id), ['c', 'b']);
  assert.equal(optionLabel({ index: 3 }), 'Option 3');
  assert.deepEqual(latestOptions(null), []);
});

test('generation note: honest when unconfigured', () => {
  assert.deepEqual(generationNote({ generation: { configured: false } }),
    { configured: false, tokenCostPerOption: null });
  assert.deepEqual(generationNote({ generation: { configured: true, tokenCostPerOption: 1000 } }),
    { configured: true, tokenCostPerOption: 1000 });
});
