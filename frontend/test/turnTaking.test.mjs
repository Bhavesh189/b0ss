// Call turn-taking (pure): echo filter, barge-in detector, turn buffer,
// typewriter pacing and voice choice. Mock timers/levels only; no audio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBargeInDetector, createTurnBuffer, isLikelyEcho, normalizeSpeech, pickDeviceVoice } from '../src/features/call/turnTaking.js';

test('echo: B0SS hearing its own words is ignored, real replies are not', () => {
  const spoken = [{ text: 'Sure, I am on it. Starting recon on example.com now.', startedAt: 1000, endsAt: 5000 }];
  assert.equal(isLikelyEcho('sure I am on it', spoken, 3000), true);
  assert.equal(isLikelyEcho('starting recon on example com', spoken, 6500), true); // inside the 2 s tail
  assert.equal(isLikelyEcho('hello hello', [{ text: 'Hello hello, I am B0SS.', startedAt: 0, endsAt: 2000 }], 1500), true);
  assert.equal(isLikelyEcho('stop and check the login page', spoken, 3000), false);
  assert.equal(isLikelyEcho('sure I am on it', spoken, 9000), false);
  assert.equal(normalizeSpeech('ठीक है।'), 'ठीक है');
});

test('barge-in: B0SS own echo never triggers; the user talking over it does (after ~200 ms)', () => {
  const d = createBargeInDetector();
  let t = 0;
  const step = (level, speaking) => d.update(level, (t += 50), { assistantSpeaking: speaking });
  for (let i = 0; i < 40; i++) assert.equal(step(0.01, false), false); // quiet room
  // B0SS speaks; the mic hears its echo at a steady 0.05
  let fired = false;
  for (let i = 0; i < 60; i++) fired ||= step(0.05 + (i % 3) * 0.005, true);
  assert.equal(fired, false, 'echo alone is not a barge-in');
  // A short cough (100 ms) is not a barge-in
  for (let i = 0; i < 2; i++) fired ||= step(0.3, true);
  for (let i = 0; i < 4; i++) fired ||= step(0.05, true);
  assert.equal(fired, false, 'short noise is not a barge-in');
  // The user talks over B0SS at normal voice level (0.09 vs 0.05 echo)
  let at = -1;
  for (let i = 0; i < 8; i++) if (step(0.09, true) && at === -1) at = i;
  assert.ok(at >= 3 && at <= 5, `fired after ~200 ms (step ${at})`);
  // only once per stretch of speech
  assert.equal(step(0.3, true), false);
  // B0SS quiet again: resets
  assert.equal(step(0.3, false), false);
});

test('turn buffer: waits for a pause before sending; interim speech keeps waiting', () => {
  const timers = [];
  const sent = [];
  const buf = createTurnBuffer({ gapMs: 900, onTurn: (x) => sent.push(x), setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: (id) => (timers[id - 1] = null) });
  buf.add('check the login page');
  buf.stillTalking();
  buf.add('and then the admin panel');
  assert.equal(sent.length, 0);
  timers.filter(Boolean).at(-1)();
  assert.deepEqual(sent, ['check the login page and then the admin panel']);
  buf.add('x');
  buf.clear();
  assert.equal(buf.pending(), '');
});

test('device voice: chosen voice wins; Hindi replies get a Hindi voice; quality voices first', () => {
  const voices = [
    { name: 'eSpeak English', lang: 'en-IN', voiceURI: 'esp' },
    { name: 'Google English India', lang: 'en-IN', voiceURI: 'g-en' },
    { name: 'Microsoft Swara Online (Natural)', lang: 'hi-IN', voiceURI: 'ms-hi' },
    { name: 'Samantha', lang: 'en-US', voiceURI: 'sam', default: true },
  ];
  assert.equal(pickDeviceVoice(voices, 'en', 'sam').voiceURI, 'sam');
  assert.equal(pickDeviceVoice(voices, 'hi', 'sam').voiceURI, 'ms-hi');
  assert.equal(pickDeviceVoice(voices, 'en').voiceURI, 'g-en');
  assert.equal(pickDeviceVoice([], 'en'), null);
});

test('createEndOfTurnDetector: fires once after speech then silence, never mid-sentence', async () => {
  const { createEndOfTurnDetector } = await import('../src/features/call/turnTaking.js');
  const d = createEndOfTurnDetector({ minLevel: 0.03, silenceMs: 900, minSpeechMs: 250 });
  let now = 0;
  const feed = (level, ms) => { let fired = 0; for (let t = 0; t < ms; t += 50) { now += 50; if (d.update(level, now)) fired += 1; } return fired; };
  assert.equal(feed(0.001, 2000), 0, 'silence alone is not a turn');
  assert.equal(feed(0.2, 600), 0, 'still talking');
  assert.equal(feed(0.001, 500), 0, 'a short pause mid-sentence is not the end');
  assert.equal(feed(0.2, 400), 0);
  assert.equal(feed(0.001, 1200), 1, 'end of turn after a real pause, exactly once');
  assert.equal(feed(0.001, 2000), 0);
  assert.equal(feed(0.2, 100), 0, 'a tiny blip...');
  assert.equal(feed(0.001, 1200), 0, '...is not a turn');
});

test('speculative endpointing: long utterance + 350ms quiet fires once, short never', async () => {
  const { createEndOfTurnDetector } = await import('../src/features/call/turnTaking.js');
  const d = createEndOfTurnDetector({ minLevel: 0.03, silenceMs: 800, minSpeechMs: 250 });
  let now = 0;
  const feed = (level, ms) => { for (let t = 0; t < ms; t += 50) { now += 50; d.update(level, now); } };
  feed(0.2, 600); // short utterance
  feed(0.001, 400);
  assert.equal(d.speculative(now), false, 'short utterance: no speculation');
  feed(0.2, 1600); // now a long utterance (speechStart kept)
  assert.equal(d.speculative(now), false, 'still talking');
  feed(0.001, 300);
  assert.equal(d.speculative(now), false, 'quiet not long enough yet');
  feed(0.001, 100);
  assert.equal(d.speculative(now), true, 'fires at the first real pause');
  assert.equal(d.speculative(now), false, 'once per utterance');
});
