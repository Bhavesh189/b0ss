/*
  Audit fixes (round 17):
  - counts never read "1 programs": t() picks the singular side of "a|b"
    when the number is exactly 1.
  - chat markdown renders GFM tables as real <table> instead of raw pipes.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

async function load(entry) {
  const base = path.join(here, '..', '.render-test');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'run-'));
  const out = path.join(dir, 'bundle.mjs');
  await build({
    entryPoints: [path.join(src, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.jsx': 'jsx', '.svg': 'text', '.png': 'empty', '.webp': 'empty' },
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ MODE: 'test', DEV: false, PROD: true, BASE_URL: '/' }),
      __APP_VERSION__: JSON.stringify('test'),
    },
    external: ['react', 'react-dom', 'react-dom/server', 'react-router-dom'],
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
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

test('counts: 1 program, 2 programs; 1 file, 3 files; 1 voice, 0 voices', async () => {
  const { t } = await load('i18n/index.js');
  assert.equal(t('armory.countsPrograms', { programs: 1 }), '1 program');
  assert.equal(t('armory.countsPrograms', { programs: 2 }), '2 programs');
  assert.equal(t('armory.countsReports', { reports: 0 }), '0 reports');
  assert.equal(t('armory.countsReports', { reports: 1 }), '1 report');
  assert.equal(t('library.files', { count: 1 }), '1 file');
  assert.equal(t('library.files', { count: 3 }), '3 files');
  assert.equal(t('voice.count', { count: 1 }), '1 voice');
  assert.equal(t('voice.count', { count: 0 }), '0 voices');
  assert.equal(t('feed.awaiting', { count: 1 }), '1 filed report waiting for public disclosure.');
  assert.equal(t('feed.awaiting', { count: 2 }), '2 filed reports waiting for public disclosure.');
  // Plain strings without "|" are untouched, and a missing number is safe.
  assert.equal(t('armory.tabPrograms'), 'Programs');
  assert.equal(t('library.files', {}), '{count} file|{count} files');
});

test('markdown: a GFM table renders as a table, not raw pipes', async () => {
  const mod = await load('components/markdown/Markdown.jsx');
  const Markdown = mod.default;
  const table = '| Severity | Bug |\n| --- | --- |\n| P1 | XSS |\n| P3 | Info leak |';
  const html = renderToString(h(Markdown, { text: table }));
  assert.match(html, /<table/);
  assert.match(html, /<th>Severity<\/th>/);
  assert.match(html, /<td>P1<\/td>/);
  assert.match(html, /<td>Info leak<\/td>/);
  assert.doesNotMatch(html, /\| --- \|/);
  // A lone pipe line with no separator row stays a paragraph (no crash).
  const plain = renderToString(h(Markdown, { text: 'a | b | c\n\nnext paragraph' }));
  assert.doesNotMatch(plain, /<table/);
  assert.match(plain, /a \| b \| c/);
  // Inline markup still works inside table cells.
  const bold = renderToString(h(Markdown, { text: '| A | B |\n|---|---|\n| **x** | [y](https://example.com) |' }));
  assert.match(bold, /<strong>x<\/strong>/);
  // Href is URL-normalised by safeMarkdownUrl and carries the real host.
  assert.match(bold, /href="https:\/\/example\.com\/" title="example\.com"/);
});
