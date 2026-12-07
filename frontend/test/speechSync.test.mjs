// Typewriter in step with the voice (features/call/speechSync.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechSync, estimateWordStarts, wordSpans, appendLineText } from '../src/features/call/speechSync.js';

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
  assert.equal(sync.shownAt(60000), 'Recon'.length, 'wall clock far ahead, audio still at 0: only the first word');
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
