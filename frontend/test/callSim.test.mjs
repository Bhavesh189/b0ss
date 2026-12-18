import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudioLineTracker } from '../src/features/call/audioLine.js';
import { createPreRoll } from '../src/features/call/preRoll.js';
import { createSpeechSync } from '../src/features/call/speechSync.js';
import { createEndOfTurnDetector } from '../src/features/call/turnTaking.js';
import { parseCallSummary } from '../src/features/chat/callSummary.js';

/*
  Adversarial call simulation, client side (2026-12-18): every frame
  ordering of the line protocol, interruption pre-roll, typewriter
  revive cap, summary kind marker. A line must never stick in
  "speaking" and never finish before its audio_end + drain.
*/

test('sim: audio_end before any part is remembered, part plays, then finish', () => {
  const t = createAudioLineTracker();
  assert.equal(t.onAudioEnd('L1'), true); // end raced ahead of parts
  assert.equal(t.onPart('L1'), 'start');
  assert.equal(t.canFinish('L1'), true); // closed already: drain finishes it
});

test('sim: late part after audio_end reopens; needs a second end', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  t.onAudioEnd('L1');
  assert.equal(t.canFinish('L1'), true);
  assert.equal(t.onPart('L1'), 'continue'); // late rest part
  assert.equal(t.canFinish('L1'), false, 'reopened: not finishable');
  assert.equal(t.onAudioEnd('L1'), true, 'second end closes again');
  assert.equal(t.canFinish('L1'), true);
});

test('sim: two lines open at once never overwrite each other', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  t.onPart('L2'); // new line starts while L1 still open
  t.onAudioEnd('L1');
  assert.equal(t.canFinish('L1'), true);
  assert.equal(t.canFinish('L2'), false);
  t.finished('L1');
  t.onPart('L2');
  t.onAudioEnd('L2');
  assert.equal(t.canFinish('L2'), true);
});

test('sim: cancelled audio_end kills the line; duplicates idempotent', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  assert.equal(t.onAudioEnd('L1', { cancelled: true }), false);
  assert.equal(t.onPart('L1'), 'ignore');
  assert.equal(t.canFinish('L1'), false);
  const u = createAudioLineTracker();
  u.onPart('L9');
  assert.equal(u.onAudioEnd('L9'), true);
  assert.equal(u.onAudioEnd('L9'), false, 'duplicate end is a no-op');
  assert.equal(u.canFinish('L9'), true);
});

test('sim: unscoped audio_end closes latest line only', () => {
  const t = createAudioLineTracker();
  t.onPart('L1');
  assert.equal(t.onAudioEnd(null), true);
  assert.equal(t.canFinish('L1'), true);
});

test('sim: pre-roll keeps interrupting words, bounded ring', () => {
  const ring = createPreRoll({ maxChunks: 4, maxMs: 1000 });
  for (let i = 0; i < 10; i += 1) ring.push(`chunk${i}`, i * 250);
  const flushed = ring.flush(1000, 2250);
  assert.ok(flushed.length <= 4);
  assert.equal(flushed.at(-1), 'chunk9', 'newest interrupting audio kept');
  assert.equal(ring.size, 0, 'flush clears');
  const ring2 = createPreRoll();
  ring2.push('sent1', 1000, true);
  ring2.push('unsent1', 1250, false);
  assert.deepEqual(ring2.flush(2500, 1500), ['unsent1'], 'already-sent chunks never duplicate');
});

test('sim: typewriter revive is capped until next part starts', () => {
  let played = 0;
  const sync = createSpeechSync('Haan bhai hunt chal raha hai', { now: 0, progressMs: () => played });
  sync.onStart(0);
  played = 900;
  const shownBefore = sync.shownAt(900);
  assert.ok(shownBefore > 0);
  sync.onEnd();
  sync.revive(1000); // production order: revive, then extend
  sync.extendText('Haan bhai hunt chal raha hai aur report ready hai kal');
  // Rest caption arrived but rest audio not playing: estimate must
  // not run ahead even though the progress clock is far along.
  played = 60_000;
  const capped = sync.shownAt(2000);
  assert.ok(capped < 'Haan bhai hunt chal raha hai aur report'.length, `capped at ${capped}`);
  sync.onPartStart(2000);
  played = 61_000;
  assert.ok(sync.shownAt(3000) > capped, 'part start lifts the cap');
});

test('sim: end-of-turn prime after barge-in closes the utterance', () => {
  const d = createEndOfTurnDetector();
  d.prime(10_000);
  assert.equal(d.update(0.001, 10_100), false);
  assert.equal(d.update(0.001, 11_000), true, 'quiet after primed speech ends turn');
});

test('sim: summary chip is kind-based, text only a legacy fallback', () => {
  assert.deepEqual(parseCallSummary('Koi bhi summary text 1:05 yahan', 'call_summary'), { duration: '' });
  assert.deepEqual(parseCallSummary('Call summary — 2:34, 5 turns', 'call_summary'), { duration: '2:34' });
  assert.deepEqual(parseCallSummary('Call summary — 2:34, 5 turns'), { duration: '2:34' }, 'legacy text fallback');
  assert.equal(parseCallSummary('Call summary of the hunt'), null);
});
