// Typewriter in step with the voice (features/call/speechSync.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechSync, estimateWordStarts, wordSpans } from '../src/features/call/speechSync.js';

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

test('voice that never fires start: begins on its own after a moment', () => {
  const sync = createSpeechSync(text, { now: 0 });
  assert.ok(sync.shownAt(2000) >= 'Recon'.length);
});
