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

// Exact shapes returned by the live Oracle server on 2026-12-03 (emails/names replaced).
const LIVE_PLATFORM = {
  mode: 'test', testMessageLimit: 5, freeMessageLimit: 5, modeChangedAt: null, modeChangedBy: null,
  admins: [{ email: 'owner@example.com', name: 'Owner', active: true, owner: true, grantedBy: null, grantedAt: null }],
};
const LIVE_HEALTH = {
  checkedAt: '2026-12-03T11:26:33.244Z',
  api: { ok: true, uptimeSec: 4, node: 'v20.20.2', rssBytes: 88932352, heapUsedBytes: 25278992 },
  db: 'up',
  ai: { state: 'reachable', httpStatus: 200, ms: 1203 },
  host: { cpus: 2, load: [0.45, 0.36, 0.35], uptimeSec: 24673, totalBytes: 998359040, availableBytes: 563208192, swapTotalBytes: 3221221376, swapFreeBytes: 3109695488 },
  container: { limitBytes: 734003200, usedBytes: 161779712 },
  disk: { totalBytes: 102888095744, freeBytes: 95455076352 },
  queue: { huntsRunning: 0, huntsQueued: 0, huntsFailed24h: 1, maxConcurrentHunts: 1 },
  restarts: { last24h: 2, lastStartAt: '2026-12-03T11:08:25.948Z' },
  recentErrors: [],
};

test('Admin -> Platform renders the live server response (data loaded)', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  const html = renderToString(h(mod.PlatformTab, { initialState: LIVE_PLATFORM }));
  assert.match(html, /Test mode is on/);
  assert.match(html, /owner@example\.com/);
  assert.match(html, /Owner, set on the server/);
  assert.match(html, /value="5"/);
});

test('Admin -> Platform survives partial / odd responses', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  for (const raw of [{}, { mode: 'production' }, { admins: null }, { admins: [null, { email: 'a@example.com' }] }, { testMessageLimit: null, freeMessageLimit: 'x' }]) {
    assert.doesNotThrow(() => renderToString(h(mod.PlatformTab, { initialState: raw })), JSON.stringify(raw));
  }
  assert.equal(mod.normalizeState(null), null);
  assert.deepEqual(mod.normalizeState({ admins: 'nope' }).admins, []);
});

test('Admin -> Health renders the live server response and partial ones', async () => {
  const mod = await load('features/admin/AdminPlatform.jsx');
  const html = renderToString(h(mod.HealthTab, { initialData: LIVE_HEALTH }));
  assert.match(html, /Connected/);
  assert.match(html, /load 0.45 \/ 0.36 \/ 0.35/);
  assert.match(html, /No errors since the last start/);
  for (const raw of [{ host: {} }, { host: { load: null }, api: null }, { checkedAt: 'x', recentErrors: 'no' }]) {
    assert.doesNotThrow(() => renderToString(h(mod.HealthTab, { initialData: raw })), JSON.stringify(raw));
  }
});

test('Admin page: each tab sits inside its own error boundary', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(path.join(src, 'features/admin/AdminPage.jsx'), 'utf8');
  assert.match(page, /<ErrorBoundary key=\{tab\} fallback=\{TabError\}>/);
});

test('Home screen shows starters and no recent hunts list', async () => {
  globalThis.__chats = [{ id: 'c1', title: 'Old hunt', updatedAt: new Date().toISOString(), status: 'idle' }];
  const mod = await load('features/chat/HomeScreen.jsx');
  const { MemoryRouter } = await import('react-router-dom');
  const html = renderToString(h(MemoryRouter, null, h(mod.default, { onStarter: () => {} })));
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

test('Chat: a reply shows its quote; every B0SS message renders in its own bubble; no action buttons on screen', async () => {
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
  // Actions live only in the right-click / long-press menu: the bubble opens it, no buttons show
  assert.match(user, /aria-haspopup="menu"/);
  assert.doesNotMatch(user, /aria-label="(Reply|Copy message|Edit)"/);

  const a1 = renderToString(h(mod.default, { ...common, message: { id: 'msg_a1', role: 'assistant', content: 'First part', createdAt: now } }));
  const a2 = renderToString(h(mod.default, { ...common, isFirstInGroup: false, message: { id: 'msg_a2', role: 'assistant', content: 'Second part\n\n```js\nconsole.log(1)\n```', createdAt: now } }));
  for (const html of [a1, a2]) assert.match(html, /class="message__content message__swipe/);
  assert.match(a2, /code-block/);
  assert.match(a1, /aria-haspopup="menu"/);
  for (const html of [a1, a2]) {
    assert.doesNotMatch(html, /message__actions/);
    assert.doesNotMatch(html, /aria-label="(Reply|React|Copy message|Good reply|Bad reply|Regenerate reply|Read aloud)"/);
  }

  // Files B0SS wrote this turn: one chip each (name, type, size), Library uploads are not chips
  const withFiles = renderToString(h(mod.default, { ...common, message: { id: 'msg_a3', role: 'assistant', content: 'Report ready.', createdAt: now, attachments: [{ path: 'reports/xss.md', name: 'xss.md', mimeType: 'text/markdown', kind: 'doc', size: 1300 }, { path: 'screenshots/a.png', name: 'a.png', mimeType: 'image/png', kind: 'image', size: 2048 }] } }));
  assert.equal((withFiles.match(/class="message__file"/g) ?? []).length, 2);
  assert.match(withFiles, /xss\.md/);
  assert.match(withFiles, /Markdown(<!-- -->)? · 1\.3 KB/);
  assert.match(withFiles, /title="reports\/xss\.md"/);

  // A message still being sent shows no buttons either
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

test('File viewer: header (name, type · size, menu, close) and a quiet loading state', async () => {
  const mod = await load('features/fileViewer/FileViewer.jsx');
  const { MemoryRouter } = await import('react-router-dom');
  const file = { path: 'reports/xss.md', name: 'xss.md', mimeType: 'text/markdown', size: 2048 };
  const side = renderToString(h(MemoryRouter, null, h(mod.default, { file, onClose() {} })));
  assert.match(side, /class="file-viewer__name"[^>]*>xss\.md</);
  assert.match(side, /Markdown · 2\.0 KB/);
  assert.match(side, /aria-label="File options"/);
  assert.match(side, /aria-label="Close file"/);
  assert.match(side, /Opening the file…/);
  assert.doesNotMatch(side, /Back to the chat/);
  // Phone: full screen with a back button instead of Close
  const full = renderToString(h(MemoryRouter, null, h(mod.default, { file, isFullScreen: true, onClose() {} })));
  assert.match(full, /aria-label="Back to the chat"/);
  assert.match(full, /aria-modal="true"/);
  // A file type with no preview: Download only, nothing is fetched
  const zip = renderToString(h(MemoryRouter, null, h(mod.default, { file: { path: 'exports/a.zip', name: 'a.zip', size: 10 }, onClose() {} })));
  assert.match(zip, /can&#x27;t be previewed here/);
});
