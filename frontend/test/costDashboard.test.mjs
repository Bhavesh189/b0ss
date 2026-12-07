/*
  Cost dashboard (round 0505, builder B): UsageView shows real $.
  - formatUsd: 4 decimals under $1, 2 decimals at $1 and above
  - UsageView renders $ this month, $ per hunt and $ in the daily chart tooltip
  - empty states stay honest (no fake costs)
  UsageView is bundled with esbuild (CSS stubbed) and rendered with
  react-dom/server, following screensRender.test.mjs.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { MemoryRouter } from 'react-router-dom';

import { formatUsd } from '../src/utils/tokens.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

test('formatUsd: 4 decimals under $1, 2 decimals at $1 and above', () => {
  assert.equal(formatUsd(0), '$0.0000');
  assert.equal(formatUsd(0.0168), '$0.0168');
  assert.equal(formatUsd(0.5), '$0.5000');
  assert.equal(formatUsd(0.99999), '$1.0000');
  assert.equal(formatUsd(1), '$1.00');
  assert.equal(formatUsd(1.234), '$1.23');
  assert.equal(formatUsd(12.345), '$12.35');
  assert.equal(formatUsd(undefined), '$0.0000');
  assert.equal(formatUsd(null), '$0.0000');
});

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
    define: { 'import.meta.env': JSON.stringify({ MODE: 'test', DEV: false, PROD: true, BASE_URL: '/' }) },
    external: ['react', 'react-dom', 'react-dom/server', 'react-router-dom', 'lucide-react', 'sonner', '@radix-ui/*', 'cmdk', 'qrcode-generator'],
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

const TOKENS = {
  percentUsed: 12,
  usedThisMonth: 3500,
  costThisMonth: 0.5168,
  available: 100000,
  balance: 90000,
  free: { monthly: 10000, used: 1000, remaining: 9000 },
  unlimited: false,
  dailyCap: null,
  usedToday: 3500,
  caps: null,
  daily: [
    { date: '2026-12-06', tokens: 0, costUsd: 0 },
    { date: '2026-12-07', tokens: 3500, costUsd: 0.5168 },
  ],
  hunts: [
    { chatId: 'chat-a', title: 'Shopify hunt', tokens: 1500, costUsd: 0.0168, lastAt: '2026-12-07T05:00:00.000Z' },
    { chatId: 'chat-b', title: 'Own site', tokens: 2000, costUsd: 0.5, lastAt: '2026-12-07T04:00:00.000Z' },
  ],
};

function render(tokens, View) {
  return renderToString(h(MemoryRouter, null, h(View, { tokens })));
}

test('UsageView shows $ this month, $ per hunt and $ in the daily chart tooltip', async () => {
  const mod = await load('features/usage/UsageView.jsx');
  const html = render(TOKENS, mod.default);
  // $ this month in the numbers list (label key until the coordinator applies the en.js entry).
  assert.match(html, /usage\.costThisMonth|Cost this month/);
  assert.match(html, /\$0\.5168/);
  // $ per hunt in the recent-hunts list.
  assert.match(html, /\$0\.0168/);
  assert.match(html, /\$0\.5000/);
  // $ in the daily chart tooltip (title attr, next to the token count).
  assert.match(html, /title="2026-12-07: 3,500 tokens · \$0\.5168"/);
  // Token numbers still render alongside the $ figures.
  assert.match(html, /3,500|3\.5K/);
});

test('UsageView with no usage shows honest empty states, not $0 hunts', async () => {
  const mod = await load('features/usage/UsageView.jsx');
  const empty = {
    ...TOKENS,
    percentUsed: 0,
    usedThisMonth: 0,
    costThisMonth: 0,
    usedToday: 0,
    daily: [
      { date: '2026-12-06', tokens: 0, costUsd: 0 },
      { date: '2026-12-07', tokens: 0, costUsd: 0 },
    ],
    hunts: [],
  };
  const html = render(empty, mod.default);
  assert.match(html, /\$0\.0000/);
  assert.match(html, /No hunts used tokens yet\./);
  assert.match(html, /No usage yet\./);
  assert.doesNotMatch(html, /chat-a|Shopify hunt/);
});
