/**
 * Call gaps + phantom transcript + latency (Bhavesh, 2026-12-18 14:34 IST):
 *  1. "aadhi line bolta hai, ruk jata hai, phir aadhi line" — parallel
 *     connections to Microsoft from the Oracle IP get throttled (1006
 *     after ~11.5 s measured live; single warm request 0.89 s), and a
 *     10-char first chunk plays ~0.7 s, shorter than any synthesis.
 *     Fix: one synthesis at a time (priority queue), no parallel hedge,
 *     first chunk ~3-4 s of speech.
 *  2. "report check karo" heard but never said — Groq Whisper WAS the
 *     STT (api.groq.com, whisper-large-v3); the phantom came from the
 *     style prompt itself, which contained that exact command. Fix:
 *     declarative prompt with no commands + prompt-echo gate + tighter
 *     no_speech_prob/avg_logprob silence gate.
 *  3. Timing: live log showed ttsFirstByteMs 13407 / 25227 while
 *     llmFirstClauseMs was 1115 / 4978 — TTS connection throttling was
 *     the delay, not the model or STT (sttMs 399 / 552).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { config } = await import('../src/config/env.js');
const E = await import('../src/services/edgeVoice.js');
const { firstSpeakableChunk, splitSpokenChunks } = await import('../src/services/voice.js');
const { cleanTranscript, isStylePromptEcho, sttPrompt } = await import('../src/services/stt.js');

const ANDREW = 'en-US-AndrewMultilingualNeural';
let inFlight = 0;
let maxInFlight = 0;
const sidecar = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.alloc(2000, 1));
    }, 60);
  });
});
await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
config.EDGE_TTS_URL = `http://127.0.0.1:${sidecar.address().port}`;
config.EDGE_TTS_VOICE = ANDREW;

test('edge synthesis serializes: never two live connections to Microsoft', async () => {
  E.resetEdgeCircuit?.();
  maxInFlight = 0;
  const outs = await Promise.all([
    E.edgeSpeechHedgedStream('Pehli line bhai, suno dhyaan se.', { voice: ANDREW, timeoutMs: 5000, onChunk: () => {} }),
    E.edgeSpeech('Doosri line bhai, ye bhi suno.', { voice: ANDREW, timeoutMs: 5000, priority: 1 }),
    E.edgeSpeech('Hi.', { voice: ANDREW, timeoutMs: 5000, priority: 2 }),
  ]);
  assert.ok(outs[0] && outs[1], 'real lines synthesized');
  assert.equal(outs[2], null, 'warm-up dropped instead of queueing behind real work');
  assert.equal(maxInFlight, 1, `max concurrent sidecar requests was ${maxInFlight}`);
});

test('first chunk is long enough to cover the next synthesis (no mid-line stop)', () => {
  // A lone 10-char opener no longer fires alone: it plays ~0.7 s and the
  // rest cannot be synthesized that fast, so the line stopped mid-reply.
  assert.equal(firstSpeakableChunk('Haan bhai. '), null);
  assert.equal(firstSpeakableChunk('Haan bhai. Main abhi check karta hoon, '), 'Haan bhai. Main abhi check karta hoon,');
  // A real sentence still fires at once.
  assert.equal(firstSpeakableChunk('Theek hai, samajh gaya bhai. '), 'Theek hai, samajh gaya bhai.');
  assert.equal(firstSpeakableChunk('Haan'), null, 'no partial word is ever spoken');
});

test('splitSpokenChunks: first chunk ~4s of speech, short line one synthesis', () => {
  assert.deepEqual(splitSpokenChunks('Haan bhai, samajh gaya. Main check karta hoon.'), [
    'Haan bhai, samajh gaya. Main check karta hoon.',
  ]);
  const line = 'Theek hai Bhavesh, main abhi scan shuru karta hoon. Pehle subdomains dekhunga aur phir open ports check karunga. Uske baad login pages bhi dekhunga, phir poori report dunga tumhe.';
  const chunks = splitSpokenChunks(line);
  assert.ok(chunks[0].length >= 60, `first chunk ${chunks[0].length} chars`);
  assert.equal(chunks.join(' '), line, 'line reassembles exactly');
});

test('STT prompt carries no command Whisper can hallucinate back', () => {
  for (const lang of ['hinglish', 'hi', 'en']) {
    const prompt = sttPrompt({ userLanguage: lang, userName: 'Bhavesh' });
    assert.doesNotMatch(prompt, /check karo|batao|चेक करो|बताओ|Check this/i, `${lang} prompt: ${prompt}`);
  }
});

test('prompt-echo transcripts are dropped; real speech passes', () => {
  // Silence/echo hallucinating the prompt itself:
  assert.equal(cleanTranscript('kal subah baat karte hain'), '');
  assert.equal(isStylePromptEcho('Haan bhai main theek hoon'), true);
  // The user actually asking must never be dropped:
  assert.equal(cleanTranscript('bhai report check karo abhi'), 'bhai report check karo abhi');
  assert.equal(cleanTranscript('bhai mera report ka status batao'), 'bhai mera report ka status batao');
  assert.equal(cleanTranscript('bug bounty program check karo'), 'bug bounty program check karo');
});

test.after(() => sidecar.close());
