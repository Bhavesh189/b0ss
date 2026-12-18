// Call listening + speaking (Bhavesh 2026-12-03): turn-taking, recogniser
// language, device gate for the on-device models, what the voice says aloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnBuffer, createEndOfTurnDetector, recognitionLang, scriptLanguage, TURN_GAP_MS } from '../src/features/call/turnTaking.js';
import { gateDevice, createLatencyGuard, memoryIsLow, preferHindiOverUrdu } from '../src/features/voiceEngine/deviceGate.js';
import { speakable, speechChunks } from '../src/features/voiceEngine/speakable.js';

function fakeTimers() {
  let now = 0;
  const timers = new Map();
  let id = 0;
  return {
    setTimer: (fn, ms) => (timers.set(++id, { fn, at: now + ms }), id),
    clearTimer: (i) => timers.delete(i),
    advance(ms) {
      now += ms;
      for (const [i, t] of [...timers]) if (t.at <= now) (timers.delete(i), t.fn());
    },
  };
}

test('a turn waits ~0.8 s of quiet; short pauses mid-thought stay in the same turn', () => {
  // 2026-12-17 latency fix: was 1400 ms of pure waiting after he stopped.
  assert.ok(TURN_GAP_MS >= 700 && TURN_GAP_MS <= 900, `TURN_GAP_MS=${TURN_GAP_MS}`);
  const clock = fakeTimers();
  const sent = [];
  const buf = createTurnBuffer({ onTurn: (x) => sent.push(x), ...clock });
  buf.add('mujhe ek');
  clock.advance(600); // breath, under the gap
  buf.stillTalking('report');
  clock.advance(600);
  buf.add('report chahiye');
  clock.advance(TURN_GAP_MS - 100);
  assert.deepEqual(sent, [], 'not sent mid-thought');
  clock.advance(200);
  assert.deepEqual(sent, ['mujhe ek report chahiye']);
});

test('words never get lost when the recogniser restarts without a final result', () => {
  const clock = fakeTimers();
  const sent = [];
  const buf = createTurnBuffer({ onTurn: (x) => sent.push(x), ...clock });
  buf.add('example dot com pe');
  buf.stillTalking('scan chala');
  buf.promoteTail(); // onend: the interim becomes final
  buf.stillTalking('do bhai');
  assert.equal(buf.pending(), 'example dot com pe scan chala do bhai');
  clock.advance(TURN_GAP_MS + 10);
  assert.deepEqual(sent, ['example dot com pe scan chala do bhai'], 'the unfinished tail is sent, not dropped');
});

test('server-STT end-of-turn: accepted design — long utterance ends 500 ms after he stops, short one 700 ms', () => {
  // Long utterance (>=1.8 s of speech): a finished thought, ends fast.
  const long = createEndOfTurnDetector();
  let t = 0;
  for (; t < 3000; t += 50) long.update(0.2, t); // talking 3 s
  let firedAt = null;
  for (; t < 3000 + 2000; t += 50) if (long.update(0.0, t)) { firedAt = t; break; }
  assert.ok(firedAt !== null && firedAt - 2950 <= 550, `long turn fired at +${firedAt - 2950} ms of silence (500 target)`);
  // A mid-thought pause under the gap is still the same turn.
  const d = createEndOfTurnDetector();
  t = 0;
  for (; t < 1000; t += 50) d.update(0.2, t);
  let fired = false;
  for (; t < 1000 + 500; t += 50) fired = fired || d.update(0.0, t);
  assert.equal(fired, false, 'a 0.5 s pause is still the same turn');
  d.update(0.2, t); // he continues
  fired = false;
  for (t += 50; t < 1000 + 500 + 2000; t += 50) if (d.update(0.0, t)) { fired = true; break; }
  assert.equal(fired, true, 'and the turn ends after the real stop');
  // Very short utterance ("haan…") may be a sentence starting: 700 ms room.
  const short = createEndOfTurnDetector();
  short.update(0.2, 0);
  short.update(0.2, 300);
  assert.equal(short.update(0.0, 300 + 600), false, 'short turn not cut at 0.6 s');
  assert.equal(short.update(0.0, 300 + 750), true, 'short turn ends at ~700 ms');
});

test('recogniser language: Hindi and Hinglish listen in hi-IN, all languages mapped', () => {
  assert.equal(recognitionLang('hinglish'), 'hi-IN');
  assert.equal(recognitionLang('hi'), 'hi-IN');
  assert.equal(recognitionLang('en'), 'en-IN');
  assert.equal(recognitionLang('ta'), 'ta-IN');
  assert.equal(recognitionLang('es'), 'es-ES');
  assert.equal(recognitionLang('fr-ca'), 'fr-CA');
  assert.equal(recognitionLang('xx'), 'en-IN');
  assert.equal(scriptLanguage('मेरी रिपोर्ट का स्टेटस'), 'hi');
  assert.equal(scriptLanguage('என் அறிக்கை'), 'ta');
  assert.equal(scriptLanguage('bhai report dikhao'), null);
});

test('device gate: never on weak devices, phones only with WebGPU on Wi-Fi, desktops preload when idle', () => {
  const desktop = { deviceMemory: 8, hardwareConcurrency: 8, mobile: false, webgpu: true };
  assert.deepEqual(gateDevice(desktop), { allowed: true, preload: 'idle', device: 'webgpu', reason: null });
  assert.equal(gateDevice({ ...desktop, webgpu: false }).device, 'wasm');
  assert.equal(gateDevice({ ...desktop, deviceMemory: 2 }).reason, 'low_memory');
  assert.equal(gateDevice({ ...desktop, hardwareConcurrency: 2 }).reason, 'few_cores');
  assert.equal(gateDevice({ ...desktop, saveData: true }).reason, 'save_data');
  assert.equal(gateDevice({ ...desktop, effectiveType: '3g' }).reason, 'slow_network');
  const phone = { deviceMemory: 8, hardwareConcurrency: 8, mobile: true };
  assert.equal(gateDevice(phone).reason, 'phone_without_webgpu');
  assert.deepEqual(gateDevice({ ...phone, webgpu: true }), { allowed: true, preload: 'on-call', device: 'webgpu', reason: null });
  assert.equal(gateDevice({ ...phone, webgpu: true, connectionType: 'cellular' }).allowed, false);
  assert.equal(gateDevice({ ...phone, webgpu: true, deviceMemory: undefined }).reason, 'low_memory', 'unknown memory on a phone: skip');
  assert.equal(gateDevice({ workers: false }).allowed, false);
});

test('latency guard: two turns over 2 s or one very slow turn -> back to the fallback; low memory', () => {
  const g = createLatencyGuard();
  assert.equal(g.record(900), false);
  assert.equal(g.record(2500), false);
  assert.equal(g.record(2600), true);
  const h = createLatencyGuard();
  assert.equal(h.record(7000), true);
  assert.equal(memoryIsLow({ usedJSHeapSize: 90, jsHeapSizeLimit: 100 }), true);
  assert.equal(memoryIsLow({ usedJSHeapSize: 50, jsHeapSizeLimit: 100 }), false);
  assert.equal(memoryIsLow({}), false);
  assert.equal(preferHindiOverUrdu('ur', 'hinglish'), 'hi');
  assert.equal(preferHindiOverUrdu('ur', 'ur'), 'ur');
});

test('the voice never reads links, code or markdown; sentences spoken one by one', () => {
  assert.equal(speakable('Report: https://hackerone.com/reports/1 dekh lo', 'hinglish'), 'Report: link chat mein bhej diya dekh lo');
  assert.equal(speakable('**Done** ✅ check `api.x.com`', 'en'), 'Done check api.x.com');
  assert.equal(speakable('```\ncurl x\n```', 'hi'), 'कोड चैट में है.');
  assert.deepEqual(speechChunks('Theek hai. Main abhi scan karta hoon! Ho gaya?'), ['Theek hai.', 'Main abhi scan karta hoon!', 'Ho gaya?']);
  const long = speechChunks(`${'word '.repeat(60)}, ${'more '.repeat(40)}.`, 220);
  assert.ok(long.every((c) => c.length <= 230));
});
