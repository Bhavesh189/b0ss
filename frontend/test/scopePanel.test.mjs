// The "In scope" strip under the chat header: program + asset count when
// collapsed, the full asset list (and out-of-scope list) when expanded,
// nothing at all when the hunt has no scope. Bundled with esbuild and
// rendered with react-dom/server, like screensRender.test.mjs.
import test from 'node:test';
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

const SCOPED = {
  assets: [
    { identifier: 'acme.com', assetType: 'url', programId: null, platform: 'hackerone', programName: 'Acme (public program)', maxSeverity: 'critical', instruction: 'Web app only', huntProgram: true },
    { identifier: '*.api.acme.com', assetType: 'wildcard', programId: null, platform: 'hackerone', programName: 'Acme (public program)', maxSeverity: 'high', instruction: '', huntProgram: true },
  ],
  excluded: [{ identifier: 'admin.acme.com', assetType: 'url', programName: 'Acme' }],
  huntProgram: { name: 'Acme', url: 'https://hackerone.com/acme', platform: 'hackerone' },
  programs: [],
};

test('strip: program name + count, collapsed by default (no asset list)', async () => {
  const mod = await load('features/chat/ScopePanel.jsx');
  const html = renderToString(h(mod.default, { scope: SCOPED }));
  assert.match(html, /Acme/);
  // The count string comes from chat.scope.assetsInScope in en.js (snippet in
  // the round log, applied by the coordinator); until then t() falls back to
  // the key itself, so accept either form.
  assert.match(html, /(2 assets in scope|chat\.scope\.assetsInScope)/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /acme\.com/);
  assert.doesNotMatch(html, /admin\.acme\.com/);
});

test('expanded: every asset (identifier, type, max severity, instruction) + out-of-scope list', async () => {
  const mod = await load('features/chat/ScopePanel.jsx');
  const html = renderToString(h(mod.default, { scope: SCOPED, defaultOpen: true }));
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /acme\.com/);
  assert.match(html, /wildcard/);
  // Severity / out-of-scope heading are t() strings (keys in the round log,
  // applied by the coordinator); accept the key fallback until then.
  assert.match(html, /(critical|chat\.scope\.maxSeverity)/);
  assert.match(html, /(Out of scope|chat\.scope\.outOfScope)/);
  assert.match(html, /Web app only/);
  assert.match(html, /admin\.acme\.com/);
});

test('no scope at all renders nothing (no empty box, no placeholder)', async () => {
  const mod = await load('features/chat/ScopePanel.jsx');
  assert.equal(renderToString(h(mod.default, { scope: null })), '');
  assert.equal(renderToString(h(mod.default, { scope: { assets: [], excluded: [], huntProgram: null, programs: [] } })), '');
  assert.equal(mod.hasScope(null), false);
  assert.equal(mod.hasScope({ assets: [], excluded: [], huntProgram: null, programs: [] }), false);
  assert.equal(mod.hasScope(SCOPED), true);
  // Assets without a hunt program still count as scope
  assert.equal(mod.hasScope({ assets: [{ identifier: 'x.com', assetType: 'url' }], excluded: [], huntProgram: null, programs: [] }), true);
});

test('rest client: scope() hits GET /v1/chats/:id/scope', async () => {
  const { createChatsApi } = await import('../src/services/rest/chats.js');
  const seen = [];
  const api = createChatsApi({ get: (url) => { seen.push(url); return Promise.resolve({}); } });
  await api.scope('chat_abc');
  assert.deepEqual(seen, ['/chats/chat_abc/scope']); // the http layer adds /v1, like every other method here
});
