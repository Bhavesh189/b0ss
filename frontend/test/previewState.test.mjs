import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PREVIEW_CHARS, isMarkdownName, previewKey, previewName, previewResult } from '../src/features/library/previewState.js';

test('a real text preview passes through, markdown by name', () => {
  const file = { id: 'f1', name: 'report.MD', kind: 'other' };
  assert.deepEqual(previewResult(file, { text: '# hi', truncated: false }),
    { text: '# hi', url: null, truncated: false, empty: false });
  assert.equal(isMarkdownName(previewName(file)), true);
  assert.equal(isMarkdownName('notes.md.txt'), false);
  assert.equal(isMarkdownName({}), false);
});

test('unbounded text is capped and reads truncated', () => {
  const big = 'x'.repeat(MAX_PREVIEW_CHARS + 5000);
  const res = previewResult({ id: 'f1', name: 'big.log', kind: 'other' }, { text: big });
  assert.equal(res.text.length, MAX_PREVIEW_CHARS);
  assert.equal(res.truncated, true);
  assert.equal(res.empty, false);
});

test('junk payloads read empty, never throw or reach React', () => {
  const file = { id: 'f1', name: 'a.txt', kind: 'other' };
  for (const res of [null, undefined, 'x', 5, [], { text: {} }, { text: ['a'] }, { text: 42 }, { text: '' }]) {
    const out = previewResult(file, res);
    assert.equal(out.empty, true, JSON.stringify(res));
    assert.ok(out.text === null || out.text === '');
    assert.equal(out.url, null);
  }
  // Junk truncated flag never claims truncation on its own.
  assert.equal(previewResult(file, { text: 'hi', truncated: 'yes' }).truncated, false);
  assert.equal(previewResult(file, { text: 'hi', truncated: true }).truncated, true);
});

test('image preview needs a real bounded url, else empty (no blank modal)', () => {
  const file = { id: 'f2', name: 'shot.png', kind: 'image' };
  assert.deepEqual(previewResult(file, { url: ' https://x.test/a.png ' }),
    { text: null, url: 'https://x.test/a.png', truncated: false, empty: false });
  for (const res of [null, {}, { url: '' }, { url: '   ' }, { url: {} }, { url: 42 }, { url: `https://x.test/${'a'.repeat(9000)}` }]) {
    assert.equal(previewResult(file, res).empty, true);
    assert.equal(previewResult(file, res).url, null);
  }
  // Text fields on an image (and url on text) never cross over.
  assert.equal(previewResult(file, { text: 'hi' }).text, null);
  assert.equal(previewResult({ id: 'f', name: 'a.txt', kind: 'other' }, { url: 'https://x.test' }).url, null);
});

test('pdf and junk files read empty; name is capped text', () => {
  assert.equal(previewResult({ id: 'f', name: 'a.pdf', kind: 'pdf' }, { text: 'hi' }).empty, true);
  assert.equal(previewResult(null, { text: 'hi' }).empty, false); // unknown kind = text path, still coerced
  assert.equal(previewName({ name: 'x'.repeat(100000) }).length, 300);
  assert.equal(previewName({ name: {} }), '');
  assert.equal(previewName(null), '');
});

test('preview key separates files so stale text never shows under a new title', () => {
  const a = { id: 'f1', name: 'a.txt', kind: 'other' };
  assert.equal(previewKey(a), previewKey({ ...a }));
  assert.notEqual(previewKey(a), previewKey({ ...a, id: 'f2' }));
  assert.notEqual(previewKey(a), previewKey({ ...a, kind: 'image' }));
  assert.notEqual(previewKey({ path: 'x/a.txt', name: 'a.txt', kind: 'other' }),
    previewKey({ path: 'y/a.txt', name: 'a.txt', kind: 'other' }));
  assert.equal(previewKey(null), '');
  assert.equal(previewKey('junk'), '');
  assert.ok(previewKey({ id: 'x'.repeat(100000), name: 'a', kind: 'other' }).length <= 700);
});

test('3000-trial junk fuzz: result always renderable and bounded', () => {
  const junk = [null, undefined, 0, 1, NaN, 'x', 'image', 'pdf', true, false, {}, [], 'https://x.test/a.png', Infinity];
  let seed = 11;
  const pick = () => junk[(seed = (seed * 1103515245 + 12345) % 2147483648) % junk.length];
  for (let i = 0; i < 3000; i += 1) {
    const file = { id: pick(), path: pick(), name: pick(), kind: pick(), size: pick(), updatedAt: pick() };
    const out = previewResult(file, { text: pick(), url: pick(), truncated: pick() });
    assert.ok(out.text === null || (typeof out.text === 'string' && out.text.length <= MAX_PREVIEW_CHARS));
    assert.ok(out.url === null || (typeof out.url === 'string' && out.url.length <= 8192 && out.url.trim() === out.url && out.url !== ''));
    assert.equal(typeof out.truncated, 'boolean');
    assert.equal(typeof out.empty, 'boolean');
    assert.equal(typeof previewKey(file), 'string');
    assert.ok(previewName(file).length <= 300);
  }
});
