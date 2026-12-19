// Markdown fidelity (2026-12-19 frontend cycle): the chat renderer
// renumbered every ordered list from 1 (a reply continuing "3. … 4. …"
// showed 1, 2 — wrong steps in a hunt report), swallowed a bare "**" /
// "`" token whole (plain split segments were re-checked with
// startsWith/endsWith, so "****" rendered as an empty <strong>), crashed
// on non-string text from a junk API payload, and split table cells on
// escaped pipes, shifting every column after a cell like "a \| b".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

async function loadMarkdown() {
  const base = path.join(here, '..', '.render-test');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'run-'));
  const out = path.join(dir, 'bundle.mjs');
  await build({
    entryPoints: [path.join(src, 'components/markdown/Markdown.jsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.jsx': 'jsx' },
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react-dom/server'],
    plugins: [
      {
        name: 'stubs',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'empty' }));
          b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '', loader: 'js' }));
        },
      },
    ],
  });
  return (await import(pathToFileURL(out).href)).default;
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');
const Markdown = await loadMarkdown();
const render = (text) => renderToString(h(Markdown, { text }));

test('ordered lists keep their starting number', () => {
  assert.match(render('3. third\n4. fourth'), /<ol start="3">/);
  assert.match(render('1. first\n2. second'), /<ol>/);
  assert.match(render('0. zero\n1. one'), /<ol start="0">/);
  // Junk-huge numbers must not produce a broken start attribute.
  assert.doesNotMatch(render('99999999999999999999999. far'), /start=/);
});

test('bare markers stay visible instead of vanishing', () => {
  assert.match(render('****'), /\*\*\*\*/);
  assert.doesNotMatch(render('****'), /<strong><\/strong>/);
  assert.match(render('``x`'), /`/);
  assert.match(render('**bold** and `code`'), /<strong>bold<\/strong> and <code>code<\/code>/);
});

test('non-string text renders empty, never crashes', () => {
  for (const junk of [null, undefined, 42, {}, ['x']]) {
    assert.doesNotThrow(() => render(junk));
  }
});

test('escaped pipes stay inside their table cell', () => {
  const html = render('| a \\| b | c |\n| --- | --- |\n| 1 | 2 |');
  assert.match(html, /<th>a \| b<\/th><th>c<\/th>/);
  assert.match(html, /<td>1<\/td><td>2<\/td>/);
});
