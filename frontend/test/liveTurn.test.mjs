// Call-screen live user transcript: one bubble, growing, then solid, then
// replaced by its saved copy; never a second bubble.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextLiveTurn, expireLiveTurn, showLiveTurn, LISTENING, LISTENING_TIMEOUT_MS } from '../src/features/call/liveTurn.js';
import { readRecognitionResults, createEndOfTurnDetector } from '../src/features/call/turnTaking.js';

const interim = (text) => ({ role: 'user', text, final: false });
const final = (text) => ({ role: 'user', text, final: true });

test('browser recogniser: the bubble holds the whole utterance, growing word by word, then turns solid', () => {
  let s = null;
  const seen = [];
  for (const [i, c] of [interim(LISTENING), interim('example'), interim('example.com ka'), interim('example.com ka recon'), interim('example.com ka recon karo')].entries()) {
    s = nextLiveTurn(s, c, i * 100);
    seen.push(s.text);
  }
  assert.deepEqual(seen, [LISTENING, 'example', 'example.com ka', 'example.com ka recon', 'example.com ka recon karo']);
  assert.equal(s.status, 'speaking');
  // A late "listening…" (VAD) never wipes words already shown
  s = nextLiveTurn(s, interim(LISTENING), 600);
  assert.equal(s.text, 'example.com ka recon karo');
  // A shorter guess that the longer one extends doesn't shrink the bubble
  s = nextLiveTurn(s, interim('example.com ka'), 700);
  assert.equal(s.text, 'example.com ka recon karo');
  s = nextLiveTurn(s, final('example.com ka recon karo'), 900);
  assert.deepEqual(s, { text: 'example.com ka recon karo', status: 'sent', at: 900 });
});

test('Whisper / server STT: a "listening…" bubble fills in with the final text, in the script spoken', () => {
  let s = nextLiveTurn(null, interim(LISTENING), 0);
  assert.equal(s.status, 'listening');
  s = nextLiveTurn(s, interim('हाँ अभी रुक जाओ'), 1500); // Whisper text, just before it is sent
  assert.equal(s.text, 'हाँ अभी रुक जाओ');
  s = nextLiveTurn(s, final('हाँ अभी रुक जाओ'), 1800);
  assert.equal(s.status, 'sent');
});

test('no words heard: the listening bubble goes away (at once on an empty result, else after a timeout)', () => {
  assert.equal(nextLiveTurn({ text: LISTENING, status: 'listening', at: 0 }, interim(''), 10), null);
  const s = nextLiveTurn(null, interim(LISTENING), 0);
  assert.equal(expireLiveTurn(s, LISTENING_TIMEOUT_MS - 1), s);
  assert.equal(expireLiveTurn(s, LISTENING_TIMEOUT_MS + 1), null);
});

test('sent bubble hides only once its saved copy is in the list (no duplicate, no gap)', () => {
  const sentAt = Date.parse('2026-12-03T13:00:10Z');
  const s = { text: 'haan', status: 'sent', at: sentAt };
  const older = { role: 'user', content: 'haan', createdAt: '2026-12-03T12:50:00Z' };
  const reply = { role: 'assistant', content: 'Okay.' };
  assert.equal(showLiveTurn(s, [older, reply]), true, 'an older "haan" is not this turn');
  assert.equal(showLiveTurn(s, [older, reply, { role: 'user', content: 'haan', createdAt: '2026-12-03T13:00:11Z' }]), false);
  // Call without a hunt: transcript lines
  assert.equal(showLiveTurn(s, [{ role: 'user', text: 'haan', createdAt: new Date(sentAt).toISOString() }]), false);
  // A live (not yet sent) bubble always shows
  assert.equal(showLiveTurn({ text: 'haan', status: 'speaking', at: sentAt }, [older]), true);
});

test('recogniser results: every unfinished phrase is kept, not only the newest one', () => {
  const r = (transcript, isFinal) => ({ isFinal, 0: { transcript } });
  const results = [r('pehle ye', true), r(' admin panel', false), r(' pe login check karo', false)];
  assert.deepEqual(readRecognitionResults(results, 0), { finals: ['pehle ye'], interim: 'admin panel pe login check karo' });
  assert.deepEqual(readRecognitionResults(results, 1), { finals: [], interim: 'admin panel pe login check karo' });
});

test('server STT: the level detector says when the user is talking (for the listening bubble)', () => {
  const d = createEndOfTurnDetector({ minLevel: 0.03, silenceMs: 1000, minSpeechMs: 250 });
  assert.equal(d.isTalking(0), false);
  d.update(0.2, 0);
  assert.equal(d.isTalking(100), false);
  d.update(0.2, 300);
  assert.equal(d.isTalking(300), true);
  d.update(0.0, 1400); // silence -> turn over
  assert.equal(d.isTalking(1400), false);
});
