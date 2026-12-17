// Bhavesh, 2026-12-17: top of chat simple (no hunt-option pile), header
// shows just hackwithai.xyz (no /chat link), right panel never auto-scrolls
// on load/refresh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { displayChatTitle } from '../src/features/chat/chatTitle.js';
import { shouldFollowSteps } from '../src/features/avatar/huntSteps.js';
import { metaForPath, SITE_URL } from '../src/config/seo.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (f) => readFileSync(path.join(src, f), 'utf8');

test('header title: own /chat link collapses to just hackwithai.xyz', () => {
  assert.equal(displayChatTitle('hackwithai.xyz/chat'), 'hackwithai.xyz');
  assert.equal(displayChatTitle('https://hackwithai.xyz/chat/abc123'), 'hackwithai.xyz');
  assert.equal(displayChatTitle('Hunt hackwithai.xyz/chat/abc please'), 'Hunt hackwithai.xyz please');
  assert.equal(displayChatTitle('Acme program hunt'), 'Acme program hunt');
  assert.equal(displayChatTitle('example.com/chat'), 'example.com/chat');
  // Any own-domain path/query, not only /chat; punctuation survives
  assert.equal(displayChatTitle('https://www.hackwithai.xyz/login?next=/chat/x'), 'hackwithai.xyz');
  assert.equal(displayChatTitle('Check hackwithai.xyz/chat/abc.'), 'Check hackwithai.xyz.');
  assert.equal(displayChatTitle('(hackwithai.xyz/chat/abc)'), '(hackwithai.xyz)');
  assert.equal(displayChatTitle(null), null);
});

test('every title display surface collapses the own link', () => {
  for (const f of ['layouts/Sidebar.jsx', 'layouts/CommandPalette.jsx', 'pages/LibraryPage.jsx', 'pages/WarRoomPage.jsx', 'features/chat/ChatHeader.jsx']) {
    assert.match(read(f), /displayChatTitle/, f);
  }
});

test('private route canonical is just the site, no /chat path', () => {
  assert.equal(metaForPath('/chat/abc123').canonical, `${SITE_URL}/`);
  assert.equal(metaForPath('/chat').canonical, `${SITE_URL}/`);
});

test('step log never scrolls by itself, in any state', () => {
  for (const args of [
    { seen: false, previousCount: 0, count: 12, distanceFromBottom: 0 },
    { seen: true, previousCount: 0, count: 3, distanceFromBottom: 40 }, // short restored batch (the hard-refresh bug)
    { seen: true, previousCount: 12, count: 13, distanceFromBottom: 0 }, // live step at bottom
    { seen: true, previousCount: 12, count: 12, distanceFromBottom: 0 },
  ]) assert.equal(shouldFollowSteps(args), false);
  const panel = read('features/avatarPanel/AvatarPanel.jsx');
  assert.doesNotMatch(panel, /scrollTo|scrollIntoView|scrollTop\s*=/);
  assert.match(read('features/avatarPanel/AvatarPanel.css'), /overflow-anchor: none/);
});

test('top of chat has no scope/hunt-options strips; they live in the B0SS panel', () => {
  const existing = read('features/chat/ExistingChat.jsx');
  assert.doesNotMatch(existing, /<ScopePanel|<HuntOptionsPanel/);
  assert.match(read('features/avatarPanel/AvatarPanel.jsx'), /<HuntTools chatId=\{chatId\} \/>/);
  assert.match(read('features/avatarPanel/AvatarSheet.jsx'), /<HuntTools chatId=\{chatId\} \/>/);
  const tools = read('features/avatarPanel/HuntTools.jsx');
  assert.match(tools, /<ScopePanel/);
  assert.match(tools, /<HuntOptionsPanel/);
});
