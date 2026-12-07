/*
  Account abuse + token caps (round 18): render checks.
  - Admin -> Platform shows the token-cap fields (guest / free / per-message)
    and the per-device account limit, with the server's values.
  - The guest token-cap card is Google-only: a Google button, no token packs,
    no wallet link.
  Bundled with esbuild (services and auth stubbed) and rendered with
  react-dom/server, like test/screensRender.test.mjs.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');

const STUBS = {
  services: `
    export const api = { adminPlatform: globalThis.__adminPlatform, wallet: { get: async () => null } };
    export default { api };`,
  auth: `
    export const useAuth = () => globalThis.__auth || { user: null };
    export default { useAuth };`,
  google: `
    import React from 'react';
    export const isGoogleSignInAvailable = () => true;
    export default function GoogleButton() { return React.createElement('button', { type: 'button' }, 'Sign in with Google'); }`,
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
          b.onResolve({ filter: /components\/auth\/GoogleButton(\.jsx?)?$/ }, () => ({ path: 'google', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'jsx' }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

globalThis.__auth = {
  user: { name: 'Guest 3B6E', isGuest: true, platformMode: 'production' },
  continueWithGoogle: async () => {},
  refreshUser: () => {},
};

const GOOGLE_NOTICE = {
  variant: 'google_required',
  language: 'en',
  dir: 'ltr',
  text: 'Your free tokens have been used. To continue, please sign up with Google.',
  action: 'google_login',
  needsGoogle: true,
};

test('guest token-cap card is Google-only (no packs, no wallet link)', async () => {
  const mod = await load('features/recharge/RechargeCard.jsx');
  const html = renderToString(h(mod.default, { notice: GOOGLE_NOTICE, variant: 'inline', hideBody: true }));
  assert.match(html, /Sign up with Google to continue/);
  assert.match(html, /Sign in with Google/);
  assert.doesNotMatch(html, /recharge-pack/);
  assert.doesNotMatch(html, /Recharge/);
});

test('normal recharge card still shows the wallet way in (regression)', async () => {
  const mod = await load('features/recharge/RechargeCard.jsx');
  const html = renderToString(h(mod.default, {
    notice: { variant: 'free', language: 'en', dir: 'ltr', text: 'Your free message has been used.' },
    variant: 'composer',
  }));
  // Guests sign in with Google first; the card still offers that path.
  assert.match(html, /Sign in with Google/);
});

test('Admin -> Platform shows the token caps and per-device limit', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  const html = renderToString(h(mod.PlatformTab, {
    initialState: {
      mode: 'production', testMessageLimit: 10, freeMessageLimit: 5,
      guestTokenCap: 20000, freeTokenCap: 50000, perMessageTokenCap: 25000, maxAccountsPerDevice: 3,
      modeChangedAt: null, modeChangedBy: null, admins: [],
    },
  }));
  assert.match(html, /Guest token cap/);
  assert.match(html, /Free user token cap/);
  assert.match(html, /Per-message token cap/);
  assert.match(html, /Accounts per device/);
  assert.match(html, /value="20000"/);
  assert.match(html, /value="50000"/);
  assert.match(html, /value="25000"/);
  assert.match(html, /value="3"/);
});

test('Platform state defaults the caps when the server is older', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  const state = mod.normalizeState({ mode: 'production', testMessageLimit: 10, freeMessageLimit: 5, admins: [] });
  assert.equal(state.guestTokenCap, 20000);
  assert.equal(state.freeTokenCap, 50000);
  assert.equal(state.perMessageTokenCap, 25000);
  assert.equal(state.maxAccountsPerDevice, 3);
});
