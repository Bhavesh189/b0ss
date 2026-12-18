// Call-screen live user transcript: one bubble, growing, then solid, then
// replaced by its saved copy; never a second bubble.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextLiveTurn, expireLiveTurn, showLiveTurn, liveLineOrder, LISTENING, LISTENING_TIMEOUT_MS } from '../src/features/call/liveTurn.js';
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

test('a new turn after a pause replaces the old words (never the previous utterance)', () => {
  let s = null;
  s = nextLiveTurn(s, interim('haan bhai ye bug report check karo'), 0);
  s = nextLiveTurn(s, interim('haan bhai ye bug report check karo please'), 500);
  assert.equal(s.text, 'haan bhai ye bug report check karo please');
  // The next turn starts after a pause, while the old turn's final caption
  // is still on its way (STT runs after end-of-turn): its first short words
  // are a prefix of the old turn, and must replace it, not be grown back
  // into it (live, 2026-12-07).
  s = nextLiveTurn(s, interim('haan'), 3000);
  assert.equal(s.text, 'haan');
  s = nextLiveTurn(s, interim('haan bhai'), 3400);
  assert.equal(s.text, 'haan bhai');
  // Within one turn, a shorter revision still keeps the longer guess
  s = nextLiveTurn(s, interim('haan'), 3500);
  assert.equal(s.text, 'haan bhai');
});

test('a late "listening…" after a pause starts a fresh turn instead of keeping old words', () => {
  let s = nextLiveTurn(null, interim('example.com ka recon karo'), 0);
  s = nextLiveTurn(s, interim(LISTENING), 3000);
  assert.deepEqual(s, { text: LISTENING, status: 'listening', at: 3000 });
});

test('sent bubble hides when its saved copy is worded differently (Whisper vs live words)', () => {
  const sentAt = Date.parse('2026-12-03T13:00:10Z');
  const s = { text: 'meri awaaz a rahi hai', status: 'sent', at: sentAt };
  // Whisper's saved copy, created just after the bubble went sent
  assert.equal(showLiveTurn(s, [{ role: 'user', content: 'मेरी आवाज़ आ रही है', createdAt: '2026-12-03T13:00:10Z' }]), false);
  // A message saved before the bubble went sent is a different turn: the bubble stays
  assert.equal(showLiveTurn(s, [{ role: 'user', content: 'kuch aur', createdAt: '2026-12-03T13:00:05Z' }]), true);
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
  // Accepted design (2026-12-18): a short utterance ends after 700 ms of
  // silence (500 ms for a long one) — tez endpointing, supersede keeps a
  // cut thought. 300 ms spoken, last loud at 300: still his turn at 900.
  d.update(0.0, 900);
  assert.equal(d.isTalking(900), true, 'short utterance: still his turn at 600 ms of silence');
  d.update(0.0, 1100); // 800 ms silence -> turn over
  assert.equal(d.isTalking(1100), false);
});


test('message order: a new utterance after B0SS replied goes BELOW its reply, never above', () => {
  // Regression (Bhavesh, 2026-12-17): B0SS's finished line stays on screen
  // in its end-grace hold; the live area always drew the user bubble first,
  // so his next message appeared above B0SS's previous reply.
  let seq = 0;
  const next = () => ++seq;
  // Turn 1: he speaks (seq 1), it is sent, B0SS replies (speech seq 2).
  let turn = nextLiveTurn(null, interim('pehla sawal'), 0, next());
  turn = nextLiveTurn(turn, final('pehla sawal'), 500, next());
  assert.equal(turn.seq, 1, 'the sent turn keeps the seq it started with');
  const speech = { text: 'Jawab ye hai.', seq: next() };
  assert.deepEqual(liveLineOrder(turn, speech), ['turn', 'speech'], 'the answered turn sits above the reply');
  // He speaks again while the reply is still in its end-grace hold.
  turn = nextLiveTurn(turn, interim(LISTENING), 4000, next());
  assert.ok(turn.seq > speech.seq, 'a new turn after a sent one takes a fresh seq at once');
  assert.deepEqual(liveLineOrder(turn, speech), ['speech', 'turn'], 'new message below the previous reply');
  const turn2Seq = turn.seq;
  turn = nextLiveTurn(turn, interim('dusra sawal'), 4500, next());
  assert.equal(turn.seq, turn2Seq, 'live words continue the same turn seq');
  assert.deepEqual(liveLineOrder(turn, speech), ['speech', 'turn']);
  turn = nextLiveTurn(turn, final('dusra sawal'), 6000, next());
  assert.equal(turn.seq, turn2Seq);
  const speech2 = { text: 'Dusra jawab.', seq: next() };
  assert.deepEqual(liveLineOrder(turn, speech2), ['turn', 'speech'], 'and its own reply goes below it');
});

test('liveLineOrder without seqs: sent bubble above the reply, speaking bubble below it', () => {
  const speech = { text: 'Jawab.' };
  assert.deepEqual(liveLineOrder({ text: 'sawal', status: 'sent', at: 0 }, speech), ['turn', 'speech']);
  assert.deepEqual(liveLineOrder({ text: 'aur suno', status: 'speaking', at: 0 }, speech), ['speech', 'turn']);
  assert.deepEqual(liveLineOrder({ text: LISTENING, status: 'listening', at: 0 }, speech), ['speech', 'turn']);
  assert.deepEqual(liveLineOrder(null, speech), ['speech']);
  assert.deepEqual(liveLineOrder({ text: 'sawal', status: 'sent', at: 0 }, null), ['turn']);
});
