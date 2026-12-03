/*
  Non-stop hunts (round 17):
  - the rest client sends `nonStop: true` in the message body only when the
    toggle is on, and GETs /chats/:id/spend for the hunt's spend;
  - the Composer shows the Non-stop toggle BELOW the input box (the box
    itself — attach / mic / send row — is untouched), off by default;
  - the i18n strings for the toggle and the spend chip exist.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { createChatsApi } from '../src/services/rest/chats.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');
const base = path.join(here, '..', '.render-test');

const STUBS = {
  settings: `export const useSettings = () => ({ settings: { replyLanguage: 'en', assistantName: 'B0SS' } });`,
  auth: `export const useAuth = () => ({ user: null });`,
  callNotice: `export const useCallNotice = () => null;`,
  speech: `export const useSpeechRecognition = () => ({ isListening: false, isSupported: false, toggle() {}, stop() {} });`,
  attachments: `export const useAttachments = () => ({ items: [], uploaded: [], isUploading: false, add() {}, remove() {}, clear() {} });`,
  hotkeys: `export const useHotkeys = () => {};`,
  icon: `export default function Icon() { return null; }`,
  iconButton: `
    import { createElement as h } from 'react';
    export default function IconButton({ label, onClick, className, disabled, isActive }) {
      return h('button', { 'aria-label': label, onClick, className, disabled, 'aria-pressed': isActive }, label);
    }`,
  kbd: `export default function Kbd({ children }) { return children; }`,
  replyQuote: `export function ReplyPreview() { return null; }`,
  typeAnywhere: `export const shouldTypeIntoComposer = () => false;`,
};

async function load(entry) {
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
          b.onResolve({ filter: /\/context\/SettingsContext(\.jsx?)?$/ }, () => ({ path: 'settings', namespace: 'stub' }));
          b.onResolve({ filter: /(^|\/)AuthContext(\.jsx?)?$/ }, () => ({ path: 'auth', namespace: 'stub' }));
          b.onResolve({ filter: /callNotice/ }, () => ({ path: 'callNotice', namespace: 'stub' }));
          b.onResolve({ filter: /useSpeechRecognition/ }, () => ({ path: 'speech', namespace: 'stub' }));
          b.onResolve({ filter: /useAttachments/ }, () => ({ path: 'attachments', namespace: 'stub' }));
          b.onResolve({ filter: /useHotkeys/ }, () => ({ path: 'hotkeys', namespace: 'stub' }));
          b.onResolve({ filter: /components\/IconButton/ }, () => ({ path: 'iconButton', namespace: 'stub' }));
          b.onResolve({ filter: /components\/Icon$/ }, () => ({ path: 'icon', namespace: 'stub' }));
          b.onResolve({ filter: /components\/Kbd/ }, () => ({ path: 'kbd', namespace: 'stub' }));
          b.onResolve({ filter: /ReplyQuote/ }, () => ({ path: 'replyQuote', namespace: 'stub' }));
          b.onResolve({ filter: /typeAnywhere/ }, () => ({ path: 'typeAnywhere', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

test('rest: sendMessage passes nonStop only when on; spend hits /chats/:id/spend', async () => {
  const calls = [];
  const http = {
    stream: async (url, { body }) => { calls.push({ method: 'stream', url, body }); return {}; },
    get: async (url) => { calls.push({ method: 'get', url }); return { current: null, total: { tokens: 0, costUsd: 0 } }; },
  };
  const api = createChatsApi(http);
  await api.sendMessage('chat_1', { content: 'hunt non-stop' }, { onEvent() {} });
  assert.equal(calls[0].url, '/chats/chat_1/messages');
  assert.equal('nonStop' in calls[0].body, false, 'off by default: no nonStop key at all');
  await api.sendMessage('chat_1', { content: 'hunt non-stop', nonStop: true }, { onEvent() {} });
  assert.equal(calls[1].body.nonStop, true);
  await api.spend('chat_1');
  assert.equal(calls[2].method, 'get');
  assert.equal(calls[2].url, '/chats/chat_1/spend');
});

test('i18n: non-stop toggle and hunt spend strings', async () => {
  const { t } = await load('i18n/index.js');
  assert.equal(t('chat.nonStop'), 'Non-stop hunt');
  assert.match(t('chat.nonStopHint'), /until you stop it/);
  assert.equal(t('chat.huntSpend', { tokens: '1,240', cost: '$0.01' }), 'Hunt spend: 1,240 tokens · $0.01');
});

test('Composer: Non-stop toggle sits below the box, off by default; the box is intact', async () => {
  const mod = await load('features/chat/Composer.jsx');
  const html = renderToString(h(mod.default, { onSend() {}, onStop() {} }));
  assert.match(html, /role="switch"/);
  assert.match(html, /aria-checked="false"/);
  assert.match(html, /Non-stop hunt/);
  assert.match(html, /Keeps hunting until you stop it/);
  // The input box itself is untouched: textarea + toolbar + attach/mic/send row
  assert.match(html, /id="composer-input"/);
  assert.match(html, /class="composer__box/);
  assert.match(html, /class="composer__toolbar/);
  assert.match(html, /aria-label="Attach files"/);
  assert.match(html, /class="composer__mic"/); // mic button still in the toolbar (dictation unsupported in the stub)
  // The toggle row comes AFTER the box in the markup, never inside it
  assert.ok(html.indexOf('composer__nonstop') > html.indexOf('composer__toolbar'), 'toggle is below the box');
  assert.ok(html.indexOf('composer__nonstop') > html.indexOf('composer-input'), 'toggle is below the input');
});
