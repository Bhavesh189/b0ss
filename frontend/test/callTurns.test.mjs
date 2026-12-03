// Multi-turn listening on a call (bug: turn 1 heard, turn 2+ cut off / not heard).
// Simulates a 3-turn call on both listening paths with B0SS's echo leaking
// into the start of each reply, the way a laptop mic hears its own speakers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripEcho, echoTrimSamples, isLikelyEcho, createTurnBuffer, MIN_UTTERANCE_MS } from '../src/features/call/turnTaking.js';
import { createLatencyGuard } from '../src/features/voiceEngine/deviceGate.js';

const SR = 16000;

// One call: B0SS speaks, then the user answers; t in ms
const call = [
  { b0ss: 'Namaste Bhavesh, which target should I hunt today?', user: 'example.com ka recon karo', userScript: 'Latin' },
  { b0ss: 'Okay, I found three subdomains and one open admin panel.', user: 'admin panel pe login page check karo', userScript: 'Latin' },
  { b0ss: 'The admin panel asks for a password. Should I stop here?', user: 'हाँ अभी रुक जाओ और रिपोर्ट बना दो', userScript: 'Devanagari' },
];

test('on-device Whisper path: every turn keeps the whole user sentence, echo cut off', () => {
  const spoken = [];
  let t = 0;
  const heardTurns = [];
  for (const turn of call) {
    // B0SS speaks for ~3 s
    const startedAt = t;
    const endsAt = t + 3000;
    spoken.push({ text: turn.b0ss, startedAt, endsAt });
    // The VAD hears the speakers 0.8 s before B0SS ends, then the user replies
    // 0.5 s after it ends without a 1.6 s pause, so it is ONE utterance.
    const speechStartAt = endsAt - 800;
    const userStart = endsAt + 500;
    const userMs = 2400;
    const audioMs = 300 /* pre-pad */ + (userStart + userMs - speechStartAt);
    const length = (audioMs / 1000) * SR;
    const cut = echoTrimSamples({ length, speechStartAt, assistantEndedAt: endsAt });
    const kept = ((length - cut) / SR) * 1000;
    // All of the user's speech is still there, B0SS's part is gone
    assert.ok(kept >= userMs, `turn kept ${kept}ms of ${userMs}ms`);
    assert.ok(cut / SR * 1000 >= 300 + 800, 'echo part removed');
    assert.ok(kept >= MIN_UTTERANCE_MS);
    // Whisper may still catch the last echo word or two: stripped from the text
    const transcript = `${turn.b0ss.split(' ').slice(-2).join(' ')} ${turn.user}`;
    const now = userStart + userMs + 1700;
    const text = stripEcho(transcript, spoken, now);
    assert.equal(text, turn.user);
    assert.equal(isLikelyEcho(text, spoken, now), false, 'the user part is never taken for echo');
    heardTurns.push(text);
    t = now + 2000;
  }
  assert.deepEqual(heardTurns, call.map((turn) => turn.user));
  // Hindi stays in Devanagari, exactly as spoken
  assert.match(heardTurns[2], /\p{Script=Devanagari}/u);
});

test('browser recogniser path: phrase that continues B0SS\'s words still gives the full user turn', () => {
  const spoken = [];
  let t = 0;
  const sent = [];
  let timer = null;
  const buffer = createTurnBuffer({ onTurn: (x) => sent.push(x), setTimer: (fn) => (timer = fn), clearTimer: () => (timer = null) });
  for (const turn of call) {
    spoken.push({ text: turn.b0ss, startedAt: t, endsAt: t + 3000 });
    const now = t + 3600;
    // Before the fix the recogniser's running phrase began with B0SS's tail
    const phrase = `${turn.b0ss.split(' ').slice(-4).join(' ')} ${turn.user}`;
    // Interim then final, both cleaned the same way
    buffer.stillTalking(stripEcho(phrase.split(' ').slice(0, -1).join(' '), spoken, now));
    buffer.add(stripEcho(phrase, spoken, now));
    timer?.();
    t = now + 4000;
  }
  assert.deepEqual(sent, call.map((turn) => turn.user));
});

test('pure echo (nothing from the user) is dropped, not sent as a turn', () => {
  const spoken = [{ text: 'I found three subdomains and one open admin panel.', startedAt: 0, endsAt: 3000 }];
  assert.equal(stripEcho('one open admin panel', spoken, 3500), '');
  // Audio entirely before B0SS stopped (+ tail) is cut to nothing
  assert.equal(echoTrimSamples({ length: SR, speechStartAt: 1500, assistantEndedAt: 3000 }), SR);
});

test('a user who starts with the same single word as B0SS is not cut', () => {
  const spoken = [{ text: 'Okay, scanning now.', startedAt: 0, endsAt: 1500 }];
  assert.equal(stripEcho('okay stop the scan', spoken, 2500), 'okay stop the scan');
  // and nothing is trimmed when the user started after B0SS finished
  assert.equal(echoTrimSamples({ length: SR * 2, speechStartAt: 2600, assistantEndedAt: 1500 }), 0);
});

test('old lines outside the echo window never strip a later turn', () => {
  const spoken = [{ text: 'which target should I hunt today', startedAt: 0, endsAt: 2000 }];
  assert.equal(stripEcho('which target should I hunt today', spoken, 60000), 'which target should I hunt today');
});

test('long sentences on a slower laptop do not switch the call off Whisper after turn 2', () => {
  const guard = createLatencyGuard({ slowMs: 2000 });
  // 3 turns of ~8 s speech, each written down in ~3.5 s (normal for whisper-base on CPU)
  for (let i = 0; i < 3; i += 1) assert.equal(guard.record(3500, { audioMs: 8000 }), false, `turn ${i + 1}`);
  // A short phrase that takes 3 s is still slow
  const short = createLatencyGuard({ slowMs: 2000 });
  short.record(3000, { audioMs: 800 });
  assert.equal(short.record(3000, { audioMs: 800 }), true);
});
