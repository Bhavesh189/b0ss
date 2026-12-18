// Typewriter in step with the voice (features/call/speechSync.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechSync, estimateWordStarts, wordSpans, appendLineText, isSameSpokenLine, createLiveTypedTracker } from '../src/features/call/speechSync.js';

const text = 'Recon is the first look at a target.';
const upTo = (word) => text.indexOf(word) + word.length;

test('wordSpans / estimateWordStarts: one start per word, increasing, faster at higher rate', () => {
  assert.equal(wordSpans(text).length, 8);
  const normal = estimateWordStarts(text);
  assert.equal(normal[0], 0);
  assert.ok(normal.every((t, i) => i === 0 || t > normal[i - 1]));
  const fast = estimateWordStarts(text, { rate: 2 });
  assert.ok(Math.abs(fast.at(-1) - normal.at(-1) / 2) < 1);
  // a comma adds a pause before the next word
  const [, afterComma] = estimateWordStarts('Hi, there');
  const [, plain] = estimateWordStarts('Hi there');
  assert.ok(afterComma > plain);
});

test('nothing shows before the voice starts; then the first word', () => {
  const sync = createSpeechSync(text, { now: 0 });
  assert.equal(sync.shownAt(500), 0);
  sync.onStart(600);
  assert.equal(sync.shownAt(600), 'Recon'.length);
});

test('word boundaries reveal exactly the word being spoken', () => {
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(0);
  sync.onBoundary({ charIndex: 0, charLength: 5, name: 'word' }, 0);
  assert.equal(sync.shownAt(1), upTo('Recon'));
  sync.onBoundary({ charIndex: 6, charLength: 2, name: 'word' }, 300);
  assert.equal(sync.shownAt(301), upTo('is'));
  // charLength missing (Chrome often sends 0): still the whole word
  sync.onBoundary({ charIndex: 9, name: 'word' }, 450);
  assert.equal(sync.shownAt(451), upTo('the'));
  // never goes backwards, even on a stray earlier boundary
  sync.onBoundary({ charIndex: 0, charLength: 5, name: 'word' }, 500);
  assert.equal(sync.shownAt(501), upTo('the'));
});

test('no boundary events: words follow the estimated timing from the real start', () => {
  const starts = estimateWordStarts(text);
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(1000);
  assert.equal(sync.shownAt(1000 + starts[2] - 1), upTo('is'));
  assert.equal(sync.shownAt(1000 + starts[2]), upTo('the'));
  assert.equal(sync.shownAt(1000 + starts[7] + 10), text.length);
});

test('boundaries that stop mid-line: estimate continues from the last word, more slowly', () => {
  const starts = estimateWordStarts(text);
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(0);
  sync.onBoundary({ charIndex: 6, charLength: 2 }, 400); // "is"
  const gap = starts[2] - starts[1];
  assert.equal(sync.shownAt(400 + gap), upTo('is')); // not yet: the real boundary should come first
  assert.equal(sync.shownAt(400 + gap * 1.6), upTo('the'));
});

test('sentence boundaries: exact sentence start, estimated words, capped at the sentence', () => {
  const two = 'First part here. Second part now.';
  const sync = createSpeechSync(two, { now: 0 });
  sync.onBoundary({ charIndex: 0, charLength: 16, name: 'sentence' }, 0);
  assert.equal(sync.shownAt(60000), 'First part here.'.length); // waits for the next sentence
  sync.onBoundary({ charIndex: 17, charLength: 16, name: 'sentence' }, 60001);
  assert.equal(sync.shownAt(60001), 'First part here. Second'.length);
});

test('end (or error / barge-in) shows the full text', () => {
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(0);
  sync.onEnd();
  assert.equal(sync.shownAt(1), text.length);
  assert.equal(sync.done, true);
});

test('a finished line never re-types: a late onStart after onEnd is ignored', () => {
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(0);
  assert.equal(sync.shownAt(100000), text.length);
  sync.onEnd();
  sync.onStart(200000);
  assert.equal(sync.done, true);
  assert.equal(sync.shownAt(200001), text.length);
});

test('progress clock: words follow the audio position, not the wall clock', () => {
  let progress = 0;
  const sync = createSpeechSync(text, { now: 0, progressMs: () => progress });
  sync.onStart(0);
  assert.equal(sync.shownAt(60000), 0, 'audio position 0 = nothing audible yet: no word before the first sound (accepted flow)');
  progress = 400; // 'is' starts at 310 ms
  assert.equal(sync.shownAt(60000), upTo('is'));
  progress = 800; // 'first' starts at 690 ms
  assert.equal(sync.shownAt(60000), upTo('first'));
  progress = 100000; // the audio ran to the end
  assert.equal(sync.shownAt(60000), text.length);
});

test('extendText: the line grows (first sentence, then the rest) without moving shown words', () => {
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  let progress = 400; // only 'is' spoken so far
  const sync = createSpeechSync(first, { now: 0, progressMs: () => progress });
  sync.onStart(0);
  assert.equal(sync.shownAt(0), upTo('is'));
  assert.equal(sync.extendText(full), true);
  assert.equal(sync.text, full);
  assert.equal(sync.shownAt(0), upTo('is'), 'shown words do not move when the line grows');
  progress = 100000;
  assert.equal(sync.shownAt(0), full.length, 'the rest types on afterwards');
  // Not an extension: refused, text unchanged, nothing re-types.
  assert.equal(sync.extendText('Something else entirely.'), false);
  assert.equal(sync.text, full);
  assert.equal(sync.extendText(full), false);
});

test('appendLineText: a duplicate or overlap is kept once, a continuation is appended', () => {
  assert.equal(appendLineText('', 'Hello there.'), 'Hello there.');
  assert.equal(appendLineText('Hello there.', 'Hello there.'), 'Hello there.');
  assert.equal(appendLineText('Hello there.', 'Hello there. How are you?'), 'Hello there. How are you?');
  assert.equal(appendLineText('Hello there.', 'How are you?'), 'Hello there. How are you?');
  assert.equal(appendLineText('Hello ', 'there.'), 'Hello there.');
  assert.equal(appendLineText('Hello there.', ''), 'Hello there.');
});

test('onResume: a fallback voice takes over mid-line without re-typing shown words', () => {
  const sync = createSpeechSync(text, { now: 0 });
  sync.onStart(0);
  sync.onBoundary({ charIndex: 6, charLength: 2, name: 'word' }, 300); // 'is'
  assert.equal(sync.shownAt(301), upTo('is'));
  // Server audio failed at the third word; the device voice resumes there.
  sync.onResume(5000, 9); // char 9 is 'the'
  assert.equal(sync.shownAt(5000), upTo('the'), 'the resumed word shows, earlier words stay');
  assert.equal(sync.shownAt(5001), upTo('the'));
  // The rest follows the estimate from the resume point, not from 0.
  const starts = estimateWordStarts(text);
  assert.equal(sync.shownAt(5000 + (starts[3] - starts[2]) - 1), upTo('the'));
  assert.equal(sync.shownAt(5000 + (starts[3] - starts[2])), upTo('first'));
});

test('revive: a finished line that grows types on instead of re-typing', () => {
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  const sync = createSpeechSync(first, { now: 0 });
  sync.onStart(0);
  sync.onEnd(); // the first sentence finished; the rest is coming
  assert.equal(sync.done, true);
  assert.equal(sync.extendText(full), false, 'a finished line cannot grow until revived');
  sync.revive(100);
  assert.equal(sync.done, false);
  assert.equal(sync.extendText(full), true);
  assert.equal(sync.shownAt(100), first.length, 'the words already shown stay shown');
  assert.equal(sync.shownAt(100000), full.length, 'the rest types on');
});

test('revealUpTo: words a fallback pass already typed stay shown', () => {
  const sync = createSpeechSync(text, { now: 0 });
  sync.revealUpTo(10, 100); // mid-'the'
  assert.equal(sync.shownAt(100), upTo('the'));
  sync.onStart(200);
  assert.equal(sync.shownAt(200), upTo('the'), 'starting the voice does not restart the line');
  const starts = estimateWordStarts(text);
  assert.equal(sync.shownAt(200 + (starts[3] - starts[2])), upTo('first'));
});

test('revive after the line left the screen: a remounted typewriter resumes, never restarts at 0', () => {
  // Live call, 2026-12-07: the first sentence finishes, the line goes done
  // and leaves the screen; seconds later the rest revives it. TypedLine
  // reads shownAt() on mount — it must come back with the first sentence
  // already shown, not an empty line that types the reply a second time.
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  const sync = createSpeechSync(first, { now: 0 });
  sync.onStart(0);
  sync.onEnd(); // device voice finished the first sentence
  assert.equal(sync.shownAt(2000), first.length, 'the finished line shows whole while it leaves');
  sync.revive(5000); // caption 2, seconds later (grace long expired)
  assert.equal(sync.extendText(full), true);
  assert.equal(sync.shownAt(5000), first.length, 'the remounted line resumes from the first sentence');
  assert.ok(sync.shownAt(5000) > 0, 'never 0 on remount');
  assert.equal(sync.shownAt(100000), full.length, 'the rest types on from there');
});

test('isSameSpokenLine: the saved copy of a live-typed reply is the same reply', () => {
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  assert.equal(isSameSpokenLine(first, full), true, 'saved full reply extends the typed first sentence');
  assert.equal(isSameSpokenLine(full, first), true, 'either direction counts');
  assert.equal(isSameSpokenLine(full, full), true, 'identical texts match');
  assert.equal(isSameSpokenLine('  Recon is the first look  ', full), true, 'surrounding space is ignored');
  assert.equal(isSameSpokenLine('Something else entirely.', full), false, 'a different reply is not the same line');
  assert.equal(isSameSpokenLine('Recon is the first look at another target.', full), false, 'same start, different ending: not the same line');
  assert.equal(isSameSpokenLine('', full), false, 'empty never matches');
  assert.equal(isSameSpokenLine(null, full), false);
  assert.equal(isSameSpokenLine('Haan', 'Haan, bilkul sahi hai.'), true, 'a short first sentence still matches its reply');
});

test('real-call sequence: the reply types exactly once (Bhavesh, real call 2026-12-07)', () => {
  // The bug: on a real call the reply typed fully, disappeared, then
  // re-typed from the start. The sequence: caption 1 (first sentence) ->
  // device-voice speech-end kills the live line -> the saved full reply
  // arrives -> caption 2 revives the live line. Walk it through the units
  // the fix actually uses (tracker + sync); the old code fails it — it had
  // no tracker, and a remounted TypedLine restarted at 0.
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  let now = 0;
  const tracker = createLiveTypedTracker({ now: () => now });
  const sync = createSpeechSync(first, { now: 0 });

  // Caption 1: the first sentence arrives and types with the voice.
  tracker.note(first);
  sync.onStart(0);
  assert.equal(sync.shownAt(2000), first.length, 'the first sentence types out with the voice');

  // Device-voice speech-end kills the live line after the first sentence —
  // but the words stay shown while it leaves: never disappears mid-type.
  sync.onEnd();
  assert.equal(sync.shownAt(2500), first.length, 'the finished first sentence stays shown');

  // The saved full reply arrives: it is the same reply, so it must never animate.
  now = 3000;
  assert.equal(tracker.wasTyped(full), true, 'saved full reply is the live-typed reply: no second pass');
  assert.equal(tracker.wasTyped('Something else entirely.'), false, 'a different reply still animates');

  // Caption 2 revives the live line: it resumes from the first sentence, never 0.
  sync.revive(5000);
  assert.equal(sync.extendText(full), true);
  assert.equal(sync.shownAt(5000), first.length, 'the remounted line resumes from the first sentence');
  assert.ok(sync.shownAt(5000) > 0, 'never 0 on remount');

  // The rest types on from there, the shown count never goes backwards,
  // and the finished text stays.
  let last = first.length;
  for (const t of [6000, 8000, 12000, 20000, 100000]) {
    const shown = sync.shownAt(t);
    assert.ok(shown >= last, `shown never goes backwards (${last} -> ${shown} at ${t}ms)`);
    last = shown;
  }
  assert.equal(sync.shownAt(100000), full.length, 'the rest types on to the full reply');
  assert.equal(sync.shownAt(200000), full.length, 'the finished reply stays');
});

test('createLiveTypedTracker: a short history, not latest-only, and only inside the window', () => {
  let now = 0;
  const tracker = createLiveTypedTracker({ now: () => now });
  tracker.note('First reply here.', 'turn-1');
  tracker.note('Second reply here.', 'turn-2');
  // A saved copy can arrive after the next turn already started typing:
  // the earlier turn still matches (callfix-v2: history, not latest-only).
  assert.equal(tracker.wasTyped('First reply here.'), true, 'an earlier turn still matches while inside the window');
  assert.equal(tracker.wasTyped('Second reply here.'), true, 'the latest turn matches too');
  assert.equal(tracker.wasTyped('Something else entirely.'), false, 'a different reply still animates');
  // A lineId match beats text: a stream-break re-completion with different
  // wording is still the same line.
  assert.equal(tracker.wasTyped('First reply, reworded after a break.', 'turn-1'), true, 'lineId match, even with different text');
  assert.equal(tracker.wasTyped('First reply here.', 'turn-9'), true, 'text match still works without a lineId');
  now = 5 * 60 * 1000 + 1;
  assert.equal(tracker.wasTyped('Second reply here.'), false, 'outside the window the saved copy animates again');
  // Empty notes never record a line.
  const fresh = createLiveTypedTracker({ now: () => 0 });
  fresh.note('   ');
  assert.equal(fresh.wasTyped('   '), false);
});

test('isSameSpokenLine: whitespace-joined re-completions match (no second typing pass)', () => {
  // Stream-break re-completion: the live line said "S1. Rest", the saved
  // copy joins the parts with a blank line.
  assert.equal(isSameSpokenLine('First sentence. The rest here.', 'First sentence.\n\nThe rest here.'), true);
  assert.equal(isSameSpokenLine('First sentence.\n\nThe rest here.', 'First sentence. The rest here.'), true);
  assert.equal(isSameSpokenLine('First sentence.', 'First sentence. The rest here.'), true, 'a prefix still matches');
  assert.equal(isSameSpokenLine('First sentence. The rest here.', 'Something else entirely.'), false);
});

test('no-caption-1 sequence: a short single-sentence reply types once (tracker + sync)', () => {
  // The no-caption-1 path: a short Hinglish reply has no pre-speak, so the
  // caption IS the full reply and the saved copy arrives right after it.
  // The live line types it; the saved copy must match the tracker.
  const reply = 'Haan, samajh gaya.';
  let now = 0;
  const tracker = createLiveTypedTracker({ now: () => now });
  const sync = createSpeechSync(reply, { now: 0 });
  tracker.note(reply, 'turn-1');
  sync.onStart(0);
  assert.ok(sync.shownAt(1500) > 0, 'the live line types with the voice');
  sync.onEnd();
  now = 1000;
  assert.equal(tracker.wasTyped(reply, 'turn-1'), true, 'the saved copy is the same line: no second pass');
  assert.equal(tracker.wasTyped('Haan, samajh gaya. Aur kuch?', 'turn-1'), true, 'lineId match even when the saved text grew');
});

test('no-start fallback: waits for onStart, but a voice that never reports start still reveals', () => {
  const sync = createSpeechSync('Recon is the first look at a target.', { now: 0 });
  assert.equal(sync.shownAt(1000), 0, 'inside the no-start window: nothing shown before the voice');
  assert.equal(sync.shownAt(5999), 0, 'still waiting just before the fallback (accepted flow: text never before voice)');
  assert.ok(sync.shownAt(6500) > 0, 'past the window the estimate reveals instead of sitting invisible');
  // A late real start never moves the reveal backwards.
  const shown = sync.shownAt(6500);
  sync.onStart(6500);
  assert.ok(sync.shownAt(6500) >= shown, 'late onStart keeps shown words');
});

test('revive (device voice): the rest waits for its voice, then types on', () => {
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  const sync = createSpeechSync(first, { now: 0 });
  sync.onStart(0);
  sync.onEnd();
  sync.revive(5000); // rest caption arrived; its device voice has not started
  assert.equal(sync.extendText(full), true);
  assert.equal(sync.shownAt(6000), first.length, 'no typing ahead of the rest voice');
  sync.onStart(6000);
  assert.equal(sync.shownAt(6000), first.length, 'start keeps shown words');
  assert.equal(sync.shownAt(100000), full.length, 'the rest types on with the voice');
});

test('revive (server audio): the playback clock caps the reveal at audio actually played', () => {
  const first = 'Recon is the first look';
  const full = 'Recon is the first look at a target.';
  let playedMs = 0;
  const sync = createSpeechSync(first, { now: 0, progressMs: () => playedMs });
  sync.onStart(0);
  playedMs = 100000;
  sync.onEnd();
  sync.revive(5000);
  assert.equal(sync.extendText(full), true);
  playedMs = 0; // rest audio has not played a millisecond yet
  assert.equal(sync.shownAt(60000), first.length, 'wall clock cannot type the rest ahead of its audio');
});
