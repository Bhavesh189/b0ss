// Typewriter reveal for B0SS replies: pace, word boundaries, finish within ~2.5 s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { revealStep, FINISH_WITHIN_MS } from '../src/features/chat/typewriter.js';

function run(text, frameMs = 16.7) {
  let pos = 0;
  let ms = 0;
  const cuts = [];
  while (pos < text.length && ms < 20000) {
    const step = revealStep(pos, text, frameMs);
    pos = step.pos;
    ms += frameMs;
    cuts.push(step.shown);
    assert.ok(cuts.length < 2 || step.shown >= cuts.at(-2), 'never goes backwards');
  }
  return { ms, cuts };
}

test('a long reply (5,000 chars) still finishes within ~2.5 s', () => {
  const text = 'word '.repeat(1000);
  const { ms } = run(text);
  assert.ok(ms <= FINISH_WITHIN_MS + 400, `took ${ms}ms`);
});

test('a short reply types at a natural pace (not instantly)', () => {
  const { ms } = run('Hi Bhavesh, starting the hunt now.');
  assert.ok(ms > 250 && ms < 900, `took ${ms}ms`);
});

test('every cut ends on a word boundary (no half words), in any script', () => {
  for (const text of ['Scanning the target for open ports and leaks.', 'मैं अभी टारगेट स्कैन कर रहा हूँ और रिपोर्ट बना रहा हूँ', 'Main abhi scan kar raha hoon']) {
    const { cuts } = run(text);
    for (const cut of cuts) assert.ok(cut === 0 || cut === text.length || /\s/.test(text[cut]), `cut ${cut} in "${text}"`);
  }
});

test('streaming: text that grows keeps revealing from where it was', () => {
  let text = 'First part ';
  const first = revealStep(0, text, 50);
  text += 'and then more words arrive from the server';
  const next = revealStep(first.pos, text, 50);
  assert.ok(next.pos > first.pos && next.shown >= first.shown && next.shown <= text.length);
});

test('a frozen background tab does not dump the whole reply in one frame', () => {
  const text = 'x '.repeat(3000);
  assert.ok(revealStep(0, text, 60000).shown < text.length);
});

test('done text stays done', () => {
  assert.deepEqual(revealStep(10, 'short', 16), { pos: 5, shown: 5 });
  assert.deepEqual(revealStep(0, '', 16), { pos: 0, shown: 0 });
});

import { isRevealed, markRevealed } from '../src/features/chat/typewriter.js';

test('r15: a reply typed once (or spoken live on a call) never types again', () => {
  assert.equal(isRevealed({ key: 'reply-temp-1' }), false);
  markRevealed({ key: 'reply-temp-1', text: 'Haan Bhavesh,  scan shuru.' });
  assert.equal(isRevealed({ key: 'reply-temp-1' }), true, 'same bubble key (clientKey survives the saved id)');
  assert.equal(isRevealed({ key: 'msg_saved', text: 'Haan Bhavesh, scan shuru.' }), true, 'the saved copy of a spoken line');
  assert.equal(isRevealed({ key: 'msg_other', text: 'Something new' }), false);
});

test('callfix-v2: a bubble that becomes revealed mid-animation is revealed on re-check (no latched animate)', () => {
  // The v1 bug: useTypewriter latched its animate decision at mount, so a
  // bubble that started typing before its live line marked it revealed
  // kept typing — then the saved copy typed it again. The hook now re-checks
  // isRevealed on every render; this is the contract it re-checks against:
  // a live line marks the full reply, and the saved copy (new id, same
  // text) is revealed the moment it renders.
  const liveText = 'Haan, samajh gaya. Hunt shuru kar raha hoon.';
  assert.equal(isRevealed({ key: 'msg_callfix2', text: liveText }), false, 'not revealed before the live line marks it');
  markRevealed({ text: liveText });
  assert.equal(isRevealed({ key: 'msg_callfix2', text: liveText }), true, 'revealed once the live line marked it — the saved copy shows at once');
  assert.equal(isRevealed({ key: 'msg_callfix2', text: 'Haan, samajh gaya. Hunt shuru kar raha hoon.  ' }), true, 'whitespace-normalised match');
  assert.equal(isRevealed({ key: 'msg_other2', text: 'Something new entirely.' }), false, 'a different reply still animates');
});

test('a long unbroken token never reveals half a grapheme (flag, family, Devanagari)', () => {
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const text of [
    `${'x'.repeat(20)}${'🇮🇳'.repeat(10)} end`,
    `${'a'.repeat(17)}${'👨‍👩‍👧‍👦'.repeat(5)} end`,
    `${'किताब'.repeat(10)} end`,
    `https://example.com/${'🇮🇳'.repeat(8)}`,
  ]) {
    const boundaries = new Set([0, text.length]);
    for (const part of seg.segment(text)) boundaries.add(part.index);
    const { cuts } = run(text);
    for (const cut of cuts) {
      assert.ok(boundaries.has(cut), `cut ${cut} splits a grapheme in ${JSON.stringify(text.slice(0, 30))}…`);
      assert.ok(!/[\uD800-\uDBFF]$/.test(text.slice(0, cut)), 'no lone surrogate shown');
    }
    assert.equal(cuts.at(-1), text.length, 'still reveals the whole reply');
  }
});
