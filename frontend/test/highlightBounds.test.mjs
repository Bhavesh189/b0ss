// Highlighter worst case (2026-12-19 frontend cycle): the file viewer
// highlights hunt evidence / target code up to 200k chars. Unterminated
// block comments and escaped-quote strings made the one-regex pass
// quadratic — every opener rescanned to end of file — freezing the tab
// for seconds (measured 3.6s js comment, 4.2s markup at the 200k cap,
// ~1s for a 40k escaped-quote string) on a crafted or just odd file.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { highlight } from '../src/utils/highlight.js';

const join = (tokens) => tokens.map((tok) => tok.text).join('');
const typesOf = (tokens, type) => tokens.filter((tok) => tok.type === type).map((tok) => tok.text);

// Generous ceiling: fixed code runs these in ~150ms on the VM; the
// quadratic version needs seconds. Round-trip must stay exact either way.
function fastRoundTrip(text, lang) {
  const started = Date.now();
  const tokens = highlight(text, lang);
  const elapsed = Date.now() - started;
  assert.equal(join(tokens), text);
  assert.ok(elapsed < 1200, `${lang} highlight of ${text.length} chars took ${elapsed}ms`);
  return tokens;
}

test('unterminated block comments at the viewer cap stay fast', () => {
  fastRoundTrip('/* '.repeat(66666), 'js'); // 199,998 chars, no closer
  fastRoundTrip('/* '.repeat(66666), 'css');
  fastRoundTrip('<!-- '.repeat(40000), 'markup'); // 200,000 chars
});

test('escaped-quote strings with no closer stay fast', () => {
  fastRoundTrip(`"${'\\"'.repeat(30000)}`, 'js'); // 60k chars, one line
  fastRoundTrip(`\`${'\\`'.repeat(30000)}`, 'js');
  fastRoundTrip(`'${"\\'".repeat(30000)}`, 'py');
});

test('normal highlighting is unchanged, small and large files', () => {
  // Small file: a long licence-style comment and long string still tokenise
  // whole (exact pass).
  const licence = `/* ${'word '.repeat(400)}*/\nconst s = "${'x'.repeat(900)}";\n`;
  const small = highlight(licence, 'js');
  assert.equal(join(small), licence);
  assert.equal(typesOf(small, 'comment').length, 1);
  assert.ok(typesOf(small, 'string')[0].length > 900);

  // Large file (>8k): ordinary comments/strings/keywords still highlight.
  const large = `${'const a = 1;\n'.repeat(1000)}const ok = "yes"; /* short */\n`;
  const tokens = fastRoundTrip(large, 'js');
  assert.ok(typesOf(tokens, 'keyword').includes('const'));
  assert.ok(typesOf(tokens, 'string').includes('"yes"'));
  assert.ok(typesOf(tokens, 'comment').includes('/* short */'));
});
