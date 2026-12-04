/*
  Admin "Grant tokens" (infinity round, step 2):
  - the rest client posts { amount } to /admin/users/:id/grant-tokens;
  - the Admin -> Users detail view shows the token balance and a
    "Grant tokens" amount + button (max 10,000,000 per grant).
  Bundled with esbuild (services stubbed) and rendered with
  react-dom/server, like test/abuseCaps.test.mjs.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { createAdminAnalyticsApi } from '../src/services/rest/adminAnalytics.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

const STUBS = {
  services: `
    export const api = { adminAnalytics: globalThis.__adminAnalytics };
    export default { api };`,
  auth: `
    export const useAuth = () => globalThis.__auth || { user: null };
    export default { useAuth };`,
  settings: `
    import React from 'react';
    export const useSettings = () => ({ mode: 'production', settings: {}, isLoaded: true, updateSetting: () => {} });
    export function SettingsProvider({ children }) { return children; }`,
};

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
          b.onResolve({ filter: /\/services(\/index(\.js)?)?$/ }, () => ({ path: 'services', namespace: 'stub' }));
          b.onResolve({ filter: /AuthContext(\.jsx?)?$/ }, () => ({ path: 'auth', namespace: 'stub' }));
          b.onResolve({ filter: /SettingsContext(\.jsx?)?$/ }, () => ({ path: 'settings', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'jsx' }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

test('rest client posts the grant to /admin/users/:id/grant-tokens', async () => {
  const calls = [];
  const http = { post: async (url, body) => { calls.push([url, body]); return { granted: body.amount, credits: 250000 }; } };
  const api = createAdminAnalyticsApi(http);
  const out = await api.grantTokens('000000000000000000000001', 250000);
  assert.equal(out.granted, 250000);
  assert.deepEqual(calls, [['/admin/users/000000000000000000000001/grant-tokens', { amount: 250000 }]]);
});

const DETAIL = {
  user: {
    id: '000000000000000000000001', name: 'Grant Target', email: 'target@example.com',
    googleEmail: null, avatarUrl: null, type: 'email', createdAt: '2026-12-01T00:00:00.000Z',
    lastLoginAt: null, lastActiveAt: null, loginCount: 1, messageCount: 0, huntCount: 0,
    credits: 125000, blocked: false, blockedReason: null, blockedAt: null, blockedBy: null,
    createdDeviceHash: null,
  },
  activity: [],
  deviceAccounts: [],
};

test('user detail shows the token balance and a Grant tokens form', async () => {
  globalThis.__adminAnalytics = {
    user: async () => DETAIL,
    blockUser: async () => {},
    unblockUser: async () => {},
    grantTokens: async () => ({ granted: 1000, credits: 126000 }),
    bulkDeleteUsers: async () => ({ deleted: 0, skipped: [] }),
  };
  const mod = await load('features/admin/AdminAnalytics.jsx');
  const html = renderToString(h(mod.UserDetail, { id: DETAIL.user.id, onBack: () => {}, initialData: DETAIL }));
  assert.match(html, /Token balance/);
  assert.match(html, /1,25,000/);
  assert.match(html, /tokens/);
  assert.match(html, /Grant tokens/);
  assert.match(html, /type="number"/);
  assert.match(html, /placeholder="e\.g\. 100000"/);
  assert.match(html, /Block user/);
});
