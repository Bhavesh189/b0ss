import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudioLineTracker } from '../src/features/call/audioLine.js';
import { splitCallLines } from '../src/features/call/callLineVisibility.js';
import { liveLineOrder, nextLiveTurn } from '../src/features/call/liveTurn.js';

/*
  Adversarial call protocol tests (Bhavesh, 2026-12-18): try to prove the
  call system wrong — long reply spoken in parts, rest arriving late,
  barge-in, rapid turns, message order. A line may finish ONLY after the
  server's audio_end; a part ending is never the line ending.
*/

test('long reply in parts: line cannot finish before audio_end, however late the rest is', () => {
  const t = createAudioLineTracker();
  assert.equal(t.onPart('L1'), 'start'); // first sentence streams
  assert.equal(t.canFinish('L1'), false); // part played out, rest still synthesizing
  assert.equal(t.onPart('L1'), 'continue'); // rest arrives late
  assert.equal(t.canFinish('L1'), false); // rest playing, not yet closed
  assert.equal(t.onAudioEnd('L1'), true);
  assert.equal(t.canFinish('L1'), true);
});

test('audio_end for another line never closes this one', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  // End-before-part for L2 is remembered for L2 (reordering must not
  // discard it), but it never closes L1.
  assert.equal(t.onAudioEnd('L2'), true);
  assert.equal(t.canFinish('L1'), false);
  assert.equal(t.onPart('L2'), 'start');
  assert.equal(t.canFinish('L2'), true);
});

test('barge-in kills the line: late rest parts are ignored, next line starts clean', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  t.kill('L1');
  assert.equal(t.onPart('L1'), 'ignore'); // rest of the interrupted reply
  assert.equal(t.onAudioEnd('L1'), false);
  assert.equal(t.onPart('L2'), 'start');
  assert.equal(t.canFinish('L2'), false);
  t.onAudioEnd('L2');
  assert.equal(t.canFinish('L2'), true);
});

test('rapid turns: each line closes only on its own audio_end', () => {
  const t = createAudioLineTracker();
  for (const id of ['A', 'B', 'C']) {
    assert.equal(t.onPart(id), 'start');
    assert.equal(t.canFinish(id), false);
    t.onAudioEnd(id);
    assert.equal(t.canFinish(id), true);
    t.finished(id);
    assert.equal(t.canFinish(id), false);
  }
});

test('late audio_end of a barged line never closes the new line', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  t.kill('L1');
  t.onPart('L2');
  assert.equal(t.onAudioEnd('L1'), false);
  assert.equal(t.canFinish('L2'), false);
});

test('order: next user message saved while reply unsaved goes BELOW the live line', () => {
  const wallAt = 1_000_000;
  const messages = [
    { role: 'user', content: 'bhai scene kya hai', createdAt: new Date(wallAt - 5000).toISOString() },
    { role: 'user', content: 'aur suno', createdAt: new Date(wallAt + 8000).toISOString() },
  ];
  const { before, after } = splitCallLines(messages, { text: 'Bhai, lambi reply…', lineId: 'L1', wallAt });
  assert.deepEqual(before.map((m) => m.content), ['bhai scene kya hai']);
  assert.deepEqual(after.map((m) => m.content), ['aur suno']);
});

test('order: saved reply copy slot still splits correctly', () => {
  const messages = [
    { role: 'user', content: 'q1', createdAt: new Date(1000).toISOString() },
    { role: 'assistant', content: 'reply one', lineId: 'L1', createdAt: new Date(2000).toISOString() },
    { role: 'user', content: 'q2', createdAt: new Date(3000).toISOString() },
  ];
  const { before, after } = splitCallLines(messages, { text: 'reply one', lineId: 'L1', wallAt: 1500 });
  assert.deepEqual(before.map((m) => m.content), ['q1']);
  assert.deepEqual(after.map((m) => m.content), ['q2']);
});

test('order: live user bubble after B0SS line draws below it (seq)', () => {
  const speech = { seq: 5, text: 'reply' };
  let turn = nextLiveTurn(null, { text: 'naya sawaal', final: false }, 10000, 6);
  assert.deepEqual(liveLineOrder(turn, speech), ['speech', 'turn']);
  turn = nextLiveTurn(turn, { text: 'naya sawaal pura', final: true }, 11000, 7);
  assert.equal(turn.seq, 6); // same turn keeps its slot
  assert.deepEqual(liveLineOrder(turn, speech), ['speech', 'turn']);
});
