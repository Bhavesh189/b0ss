// Markdown link scan must stay linear (2026-12-19 frontend cycle): the
// inline-link pattern allowed '[' inside link text and '(' inside the URL,
// so every '[' in bracket spam rescanned to end of line — 16k '[' took
// ~700 ms per render, re-run on every streaming delta, and the same shape
// froze "Copy text" (markdownToText). Message text is model-written and the
// model reads untrusted target pages, so bracket spam is realistic input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { markdownToText } from '../src/features/chat/menuOptions.js';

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

test('bracket spam renders in linear time, not quadratic', () => {
  for (const text of ['['.repeat(32000) + 'a'.repeat(32000), '[a](x'.repeat(16000), '[a'.repeat(16000) + ']x']) {
    const t0 = performance.now();
    render(text);
    assert.ok(performance.now() - t0 < 1000, `render took ${Math.round(performance.now() - t0)}ms`);
  }
});

test('copy-text bracket spam is linear too', () => {
  for (const text of ['['.repeat(32000) + 'a'.repeat(32000), '[a](x'.repeat(16000), '!['.repeat(16000) + 'a'.repeat(16000)]) {
    const t0 = performance.now();
    markdownToText(text);
    assert.ok(performance.now() - t0 < 1000, `markdownToText took ${Math.round(performance.now() - t0)}ms`);
  }
});

test('real links still render, including IPv6 hosts', () => {
  const html = render('see [docs](https://example.com/x) and [local](http://[::1]:8080/a)');
  assert.match(html, /href="https:\/\/example\.com\/x" title="example\.com"/);
  assert.match(html, /href="http:\/\/\[::1\]:8080\/a"/);
  assert.equal(markdownToText('see [docs](https://example.com/x)'), 'see docs (https://example.com/x)');
});

test('a URL containing "(" stays literal instead of linking a truncated target', () => {
  const html = render('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))');
  assert.doesNotMatch(html, /<a /);
  assert.match(html, /Foo_\(bar\)/);
});
