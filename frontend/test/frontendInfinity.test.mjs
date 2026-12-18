// Infinity frontend round (2026-12-18): keyboard tabs, 44px touch targets,
// one h1 on home, whole-row non-stop switch, lazy file viewer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tabKeyTarget } from '../src/utils/tabKeys.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (rel) => readFileSync(path.join(src, rel), 'utf8');

test('tabKeys: arrows wrap, Home/End jump, other keys ignored', () => {
  assert.equal(tabKeyTarget('ArrowRight', 0, 3), 1);
  assert.equal(tabKeyTarget('ArrowRight', 2, 3), 0);
  assert.equal(tabKeyTarget('ArrowLeft', 0, 3), 2);
  assert.equal(tabKeyTarget('Home', 2, 3), 0);
  assert.equal(tabKeyTarget('End', 0, 3), 2);
  assert.equal(tabKeyTarget('Enter', 0, 3), null);
  assert.equal(tabKeyTarget('ArrowRight', -1, 3), null);
  assert.equal(tabKeyTarget('ArrowRight', 0, 0), null);
});

test('every tablist row handles arrow keys', () => {
  for (const file of [
    'pages/GoalsPage.jsx',
    'pages/ArmoryPage.jsx',
    'pages/LibraryPage.jsx',
    'pages/WarRoomPage.jsx',
    'features/settings/HelpSection.jsx',
  ]) {
    const jsx = read(file);
    const tablists = jsx.match(/role="tablist"/g)?.length ?? 0;
    const handlers = jsx.match(/onKeyDown=\{handleTabListKeyDown\}/g)?.length ?? 0;
    assert.equal(handlers, tablists, `${file}: ${handlers}/${tablists} tablists wired`);
  }
});

test('home: no duplicate hidden h1 beside the greeting', () => {
  const jsx = read('features/chat/ChatHeader.jsx');
  assert.doesNotMatch(jsx, /visually-hidden/);
  assert.match(jsx, /\{chatId && <h1 className="chat-header__title">/);
});

test('composer: non-stop label is inside the switch button', () => {
  const jsx = read('features/chat/Composer.jsx');
  const btn = jsx.slice(jsx.indexOf('role="switch"'), jsx.indexOf('composer__hint'));
  assert.match(btn, /role="switch"/);
  assert.match(btn, /composer__nonstop-label/);
  // No overlay tap pad eating the click on coarse pointers
  assert.doesNotMatch(read('styles/base.css'), /\.composer__nonstop::after/);
});

test('touch: coarse-pointer controls reach 44px, none left at 40px', () => {
  const css = read('styles/base.css');
  assert.doesNotMatch(css, /min-height: 40px/);
  for (const sel of ['.message-menu__item', '.call-summary__chip', '.secret-input__toggle', '.reply-preview__close', '.composer__nonstop-btn']) {
    assert.ok(css.includes(`html ${sel}`), `${sel} missing from coarse block`);
  }
});

test('file viewer loads on first open, not first paint', () => {
  const jsx = read('layouts/AppLayout.jsx');
  assert.match(jsx, /const FileViewerHost = lazyWithReload/);
  assert.doesNotMatch(jsx, /import \{ FileViewerHost \} from/);
  assert.match(jsx, /hasOpenedViewer/);
});
