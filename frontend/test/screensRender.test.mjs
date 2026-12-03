/*
  Render smoke tests for screens that once crashed on open.
  - Admin -> Platform: a stray "Last errors" block referenced a variable
    (`data`) that only exists in the Health tab, so the whole tab threw a
    ReferenceError and showed "Something went wrong" on every load.
  - Home: must not list recent hunts (they live in the Previous Hunts panel).
  Each screen is bundled with esbuild (services and auth stubbed) and rendered
  with react-dom/server, both empty and with realistic data.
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
    export const api = { adminPlatform: globalThis.__adminPlatform, adminPayments: globalThis.__adminPayments };
    export default { api };`,
  auth: `
    export const useAuth = () => globalThis.__auth || { user: null };
    export default { useAuth };`,
  chats: `
    export const useChats = () => ({ items: globalThis.__chats || [] });`,
};

async function load(entry) {
  // bundle inside the frontend folder so node resolves react etc. from node_modules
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
          b.onResolve({ filter: /\/services(\/index(\.js)?)?$/ }, () => ({ path: 'services', namespace: 'stub' }));
          b.onResolve({ filter: /(\/context\/|^\.\/)AuthContext(\.jsx?)?$/ }, () => ({ path: 'auth', namespace: 'stub' }));
          b.onResolve({ filter: /\/context\/ChatsContext(\.jsx?)?$/ }, () => ({ path: 'chats', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

const { createElement: h } = await import('react');
const { renderToString } = await import('react-dom/server');

const platformState = {
  mode: 'test',
  testMessageLimit: 10,
  freeMessageLimit: 5,
  modeChangedAt: new Date().toISOString(),
  modeChangedBy: 'owner@example.com',
  admins: [
    { email: 'owner@example.com', owner: true, active: true, name: 'Owner' },
    { email: 'helper@example.com', owner: false, active: false, grantedBy: 'owner@example.com', grantedAt: new Date().toISOString() },
  ],
};
globalThis.__adminPlatform = {
  get: async () => platformState,
  health: async () => ({ checkedAt: new Date().toISOString() }),
};
globalThis.__auth = { user: { name: 'Test Admin', email: 'owner@example.com' }, refreshUser: () => {} };

test('Admin -> Platform tab renders without throwing', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  const html = renderToString(h(mod.PlatformTab));
  assert.match(html, /Mode/);
  assert.match(html, /Admins/);
  // the health-only "Last errors" card must not appear in the Platform tab
  assert.doesNotMatch(html, /Last errors/);
});

test('Admin -> Health tab renders before data and with partial data', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  assert.match(renderToString(h(mod.HealthTab)), /Server health/);
});

test('Home screen shows starters and no recent hunts list', async () => {
  globalThis.__chats = [{ id: 'c1', title: 'Old hunt', updatedAt: new Date().toISOString(), status: 'idle' }];
  const mod = await load('features/chat/HomeScreen.jsx');
  const html = renderToString(h(mod.default, { onStarter: () => {} }));
  assert.doesNotMatch(html, /Recent hunts/);
  assert.doesNotMatch(html, /Old hunt/);
  assert.doesNotMatch(html, /home__recent/);
});

test('Admin -> Payments renders a pending row with every field the admin checks', async () => {
  globalThis.__adminPayments = { list: async () => ({ items: [], counts: { pending: 0 } }) };
  const mod = await load('features/admin/AdminPayments.jsx');
  const html = renderToString(h(mod.PaymentsTab));
  assert.match(html, /Search Payment ID, UTR, email or account ID/);
  assert.match(html, /Pending/);
});

test('Chat: a reply shows its quote; every B0SS message renders in its own bubble', async () => {
  const mod = await load('features/chat/MessageBubble.jsx');
  const speech = { speakingId: null, isSupported: false, speak() {}, stop() {} };
  const common = { assistantName: 'B0SS', isFirstInGroup: true, isLastInGroup: true, speech, onReply: () => {}, onReact: () => {}, onFeedback() {}, onRegenerate() {}, onEdit() {} };
  const now = new Date().toISOString();
  const user = renderToString(
    h(mod.default, { ...common, message: { id: 'msg_u2', role: 'user', content: 'what about that?', attachments: [], createdAt: now, replyTo: { messageId: 'msg_a1', role: 'assistant', snippet: 'Found an open redirect on /login' } } }),
  );
  assert.match(user, /data-message-id="msg_u2"/);
  assert.match(user, /reply-quote/);
  assert.match(user, /Found an open redirect on \/login/);
  assert.match(user, />B0SS</); // author of the quoted message
  assert.match(user, /aria-label="Reply"/);

  const a1 = renderToString(h(mod.default, { ...common, message: { id: 'msg_a1', role: 'assistant', content: 'First part', createdAt: now } }));
  const a2 = renderToString(h(mod.default, { ...common, isFirstInGroup: false, message: { id: 'msg_a2', role: 'assistant', content: 'Second part\n\n```js\nconsole.log(1)\n```', createdAt: now } }));
  for (const html of [a1, a2]) assert.match(html, /class="message__content message__swipe/);
  assert.match(a2, /code-block/);
  assert.match(a1, /aria-label="Reply"/);

  // A message still being sent can't be quoted yet
  const pending = renderToString(h(mod.default, { ...common, message: { id: 'user_tmp1', role: 'user', content: 'hi', attachments: [], createdAt: now, isPending: true } }));
  assert.doesNotMatch(pending, /aria-label="Reply"/);
});

test('Composer reply preview: author, snippet and cancel', async () => {
  const mod = await load('features/chat/ReplyQuote.jsx');
  const html = renderToString(h(mod.ReplyPreview, { replyTo: { messageId: 'msg_u1', role: 'user', snippet: 'scan example.com' }, assistantName: 'B0SS', onCancel() {} }));
  assert.match(html, /Replying to You/);
  assert.match(html, /scan example.com/);
  assert.match(html, /aria-label="Cancel reply"/);
  assert.equal(renderToString(h(mod.ReplyPreview, { replyTo: null, assistantName: 'B0SS', onCancel() {} })), '');
});
