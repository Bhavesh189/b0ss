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
});

test('private route canonical is just the site, no /chat path', () => {
  assert.equal(metaForPath('/chat/abc123').canonical, `${SITE_URL}/`);
  assert.equal(metaForPath('/chat').canonical, `${SITE_URL}/`);
});

test('step log never scrolls on load/refresh or status change', () => {
  // Restored history on mount: no scroll even at the bottom
  assert.equal(shouldFollowSteps({ seen: false, previousCount: 0, count: 12, distanceFromBottom: 0 }), false);
  // Status change only (count unchanged): no scroll
  assert.equal(shouldFollowSteps({ seen: true, previousCount: 12, count: 12, distanceFromBottom: 0 }), false);
  // New step while user is reading at the top: panel stays put
  assert.equal(shouldFollowSteps({ seen: true, previousCount: 12, count: 13, distanceFromBottom: 900 }), false);
  // New step while user already near the bottom: follow it
  assert.equal(shouldFollowSteps({ seen: true, previousCount: 12, count: 13, distanceFromBottom: 40 }), true);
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
