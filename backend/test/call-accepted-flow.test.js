/**
 * Accepted call flow (Bhavesh, 2026-12-18): user speaks, brief silence,
 * API call, result straight to voice (text never first on the client),
 * word-by-word reveal with the audio, barge-in cancels, chronological
 * order, per-turn timing logs, one fixed Andrew voice, no canned line,
 * tool calls speak a natural sentence first. Backend pieces tested here:
 * timing-log shape, first-clause gate, silent-caption flag, timing wiring.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { createTurnTiming, TURN_TIMING_STAGES } = await import('../src/services/voiceTurns.js');
const { firstSpeakableChunk } = await import('../src/services/voice.js');

test('turn timing: summary is stage offsets from the endpoint, no text', () => {
  let now = 10000;
  const t = createTurnTiming(() => now);
  t.mark('endpoint');
  now += 420; t.mark('sttDone');
  now += 30; t.mark('llmStart');
  now += 610; t.mark('llmFirstClause');
  now += 380; t.mark('ttsFirstByte');
  t.mark('firstAudioSent');
  const s = t.summary();
  assert.deepEqual(s, { sttMs: 420, llmStartMs: 450, llmFirstClauseMs: 1060, ttsFirstByteMs: 1440, firstAudioMs: 1440 });
  assert.ok(s.firstAudioMs <= 1800, 'typical first-audio target shape');
  assert.ok(Object.values(s).every((v) => Number.isFinite(v)), 'numbers only, never text');
  // first mark wins (a second clause/audio never rewrites the timing)
  now += 5000; t.mark('llmFirstClause'); t.mark('firstAudioSent');
  assert.equal(t.summary().firstAudioMs, 1440);
  // unknown stages are ignored, unreached stages are absent
  t.mark('nonsense');
  assert.equal(t.summary().bargeInMs, undefined);
  assert.ok(TURN_TIMING_STAGES.includes('bargeIn'));
});

test('turn timing: barge-in mark lands in the summary', () => {
  let now = 0;
  const t = createTurnTiming(() => now);
  t.mark('endpoint'); now = 1500; t.mark('firstAudioSent'); now = 2600; t.mark('bargeIn');
  assert.equal(t.summary().bargeInMs, 2600);
});

test('first clause gate: short natural opener speaks before the tool/rest', () => {
  // Tiny opener waits for the words behind it (2026-12-18 gap fix: a
  // 0.7 s first chunk guaranteed a mid-line stop).
  assert.equal(firstSpeakableChunk('Haan bhai. '), null);
  assert.equal(firstSpeakableChunk('Theek hai bhai, main kar raha hoon abhi, '), 'Theek hai bhai, main kar raha hoon abhi,');
  assert.equal(firstSpeakableChunk('Haan'), null, 'no partial word is ever spoken');
});

test('voice.js wiring: timing log, silent caption, tool opener (source guards)', async () => {
  const src = await readFile(new URL('../src/services/voice.js', import.meta.url), 'utf8');
  assert.match(src, /'call turn timing'/, 'per-turn timing is logged at first audio');
  assert.match(src, /'call client timing'/, 'client endpoint->first-audio / barge-in stop is logged');
  assert.match(src, /silent: true/, 'no-audio caption is flagged so text types word-by-word at once');
  assert.match(src, /FIRST write one short natural sentence/, 'tool calls speak a natural sentence first');
  assert.match(src, /pending: true/, 'caption before audio is pending (client holds it, text not shown)');
  assert.doesNotMatch(src, /groqSpoke = true/, 'Groq TTS stays off calls; one fixed Andrew voice');
});
