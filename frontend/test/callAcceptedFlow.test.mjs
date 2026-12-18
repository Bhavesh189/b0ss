// Accepted call flow (Bhavesh, 2026-12-18): API reply goes straight to
// voice; text NEVER appears before the audio; while speaking, text reveals
// WORD by word in step with the audio; barge-in freezes the line at the
// words actually spoken; new messages land below older ones; endpointing
// is 500 ms (long) / 700 ms (short).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSpeechSync, fallbackShownChars, wordSpans, NO_START_FALLBACK_MS } from '../src/features/call/speechSync.js';
import { createEndOfTurnDetector, createBargeInDetector, TURN_GAP_MS } from '../src/features/call/turnTaking.js';
import { liveLineOrder } from '../src/features/call/liveTurn.js';
import { splitCallLines } from '../src/features/call/callLineVisibility.js';

const text = 'Haan bhai, main abhi check kar raha hoon.';
const wordEnds = new Set([0, ...wordSpans(text).map((s) => s.end)]);

test('no text before audio: held sync shows nothing until the voice starts', () => {
  const sync = createSpeechSync(text, { now: 1000 });
  assert.equal(sync.shownAt(1000), 0);
  assert.equal(sync.shownAt(1000 + NO_START_FALLBACK_MS - 1), 0, 'still nothing before the voice');
  assert.ok(NO_START_FALLBACK_MS >= 5000, 'backstop cannot type ahead of a slow voice start');
});

test('no text before audio: first audio frame arrived but position 0 reveals nothing', () => {
  let progress = 0;
  const sync = createSpeechSync(text, { now: 0, progressMs: () => progress });
  sync.onStart(5000); // frame arrived, decode/MSE not audible yet
  assert.equal(sync.shownAt(5000), 0, 'first word must not precede first sound');
  assert.equal(sync.shownAt(9000), 0, 'wall clock alone never reveals server-audio words');
  progress = 10; // audio actually playing
  const shown = sync.shownAt(9000);
  assert.ok(shown > 0 && wordEnds.has(shown), 'first whole word with the first sound');
});

test('word-by-word reveal synced to audio progress, never partial words', () => {
  let progress = 0;
  const sync = createSpeechSync(text, { now: 0, progressMs: () => progress });
  sync.onStart(0);
  let last = 0;
  for (progress = 0; progress <= 6000; progress += 37) {
    const shown = sync.shownAt(progress);
    assert.ok(wordEnds.has(shown), `shown=${shown} is a whole-word boundary`);
    assert.ok(shown >= last, 'reveal never goes backwards');
    last = shown;
  }
  assert.equal(last, text.length, 'whole line revealed by the end of the audio');
});

test('caption-only fallback types word by word, never character by character', () => {
  let last = 0;
  for (let elapsed = 0; elapsed <= 2000; elapsed += 53) {
    const shown = fallbackShownChars(text, elapsed, 2000);
    assert.ok(wordEnds.has(shown), `shown=${shown} is a whole-word boundary`);
    assert.ok(shown >= last);
    last = shown;
  }
  assert.equal(fallbackShownChars(text, 2000, 2000), text.length);
  assert.equal(fallbackShownChars(text, 0, 2000), 0);
});

test('barge-in freezes the line at spoken words; unspoken rest never dumps', () => {
  let progress = 0;
  const sync = createSpeechSync(text, { now: 0, progressMs: () => progress });
  sync.onStart(0);
  progress = 400;
  const spoken = sync.shownAt(400);
  assert.ok(spoken > 0 && spoken < text.length);
  sync.onInterrupt();
  progress = 100000;
  assert.equal(sync.shownAt(100000), spoken, 'frozen where the voice was cut');
});

test('endpointing: 500 ms after a long utterance, 700 ms after a short one', () => {
  assert.equal(TURN_GAP_MS, 700);
  const run = (speakMs) => {
    const d = createEndOfTurnDetector({ minLevel: 0.03 });
    let now = 0;
    for (let t = 0; t < speakMs; t += 50) { now += 50; d.update(0.2, now); }
    let silence = 0;
    for (;;) { now += 50; silence += 50; if (d.update(0.001, now)) return silence; assert.ok(silence < 3000); }
  };
  assert.equal(run(2000), 500, 'long utterance ends after 500 ms quiet');
  assert.equal(run(400), 700, 'short utterance gets 700 ms');
});

test('barge-in detector fires within the 300 ms stop budget once speech is clear', () => {
  const d = createBargeInDetector();
  let now = 0;
  // B0SS speaking, mic hears only its echo (learns the echo level)
  for (let t = 0; t < 1000; t += 50) { now += 50; assert.equal(d.update(0.05, now, { assistantSpeaking: true }), false); }
  // User talks over it, clearly above echo
  let firedAt = null;
  const startedAt = now;
  for (let t = 0; t < 1000 && firedAt === null; t += 50) { now += 50; if (d.update(0.3, now, { assistantSpeaking: true })) firedAt = now - startedAt; }
  assert.ok(firedAt !== null && firedAt <= 300, `barge-in fired at ${firedAt} ms (<=300 target)`);
});

test('chronological order: new utterance below the previous reply, never above', () => {
  const speech = { seq: 3, text: 'purana jawab' };
  const turn = { seq: 4, status: 'speaking', text: 'nayi baat' };
  assert.deepEqual(liveLineOrder(turn, speech), ['speech', 'turn']);
  assert.deepEqual(liveLineOrder({ seq: 2, status: 'sent', text: 'sawaal' }, speech), ['turn', 'speech']);
  // Saved next message lands below the live line still on screen
  const lines = [
    { role: 'user', content: 'sawaal' },
    { role: 'assistant', content: 'jawab', lineId: 'L1' },
    { role: 'user', content: 'naya sawaal' },
  ];
  const { before, after } = splitCallLines(lines, { text: 'jawab', lineId: 'L1' });
  assert.deepEqual(before.map((m) => m.content), ['sawaal']);
  assert.deepEqual(after.map((m) => m.content), ['naya sawaal']);
});

test('hold-for-voice is a backstop, not an 800 ms text-first timer (source guard)', async () => {
  const src = await readFile(new URL('../src/features/call/useCallSession.js', import.meta.url), 'utf8');
  const m = /HOLD_FOR_VOICE_MS = (\d+)/.exec(src);
  assert.ok(m && Number(m[1]) >= 10000, 'text must not type before the voice starts');
  assert.match(src, /event\.silent/, 'silent captions type at once instead of holding');
  assert.match(src, /onInterrupt\(\)/, 'interrupted lines freeze instead of dumping full text');
});
