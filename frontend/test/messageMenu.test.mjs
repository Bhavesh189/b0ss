// Message menu (right-click / long-press): which options, placement, native-menu cases, copy text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { menuItems, clampMenu, keepNativeMenu, markdownToText, libraryFileName } from '../src/features/chat/menuOptions.js';

const ids = (items) => items.map((item) => item.id);
const b0ss = { id: 'msg_a', role: 'assistant', content: 'Found **two** leads' };
const mine = { id: 'msg_u', role: 'user', content: 'scan example.com' };

test('B0SS reply: reply, react, copy x2, select, save, regenerate — never share', () => {
  const items = menuItems(b0ss, { canReply: true, canReact: true, canRegenerate: true, canSave: true });
  assert.deepEqual(ids(items), ['reply', 'react', 'copy', 'copyMarkdown', 'select', 'save', 'regenerate']);
  assert.ok(!ids(items).some((id) => /share/i.test(id)));
});

test('Older B0SS reply: no regenerate (only the latest one)', () => {
  assert.ok(!ids(menuItems(b0ss, { canReply: true, canReact: true, canRegenerate: false, canSave: true })).includes('regenerate'));
});

test('Own message: reply, copy x2, select, edit, delete (danger) — no react / regenerate / save', () => {
  const items = menuItems(mine, { canReply: true, canReact: true, canEdit: true, canDelete: true, canRegenerate: true, canSave: true });
  assert.deepEqual(ids(items), ['reply', 'copy', 'copyMarkdown', 'select', 'edit', 'delete']);
  assert.equal(items.at(-1).tone, 'danger');
  assert.ok(!ids(items).some((id) => /share/i.test(id)));
});

test('Own message: React only when reacting to your own messages is supported', () => {
  const items = menuItems(mine, { canReply: true, canReactOwn: true, canEdit: true, canDelete: true });
  assert.deepEqual(ids(items), ['reply', 'react', 'copy', 'copyMarkdown', 'select', 'edit', 'delete']);
});

test('Dividers: one before the copy group and one before the closing actions', () => {
  const items = menuItems(b0ss, { canReply: true, canReact: true, canRegenerate: true, canSave: true });
  assert.deepEqual(items.filter((item) => item.divider).map((item) => item.id), ['copy', 'save']);
  // Regenerate alone (an empty reply can't be saved) still gets its divider
  const lone = menuItems({ ...b0ss, content: '' }, { canRegenerate: true, canSave: true });
  assert.deepEqual(lone.map((item) => [item.id, Boolean(item.divider)]), [['regenerate', true]]);
});

test('No option is ever a like / dislike / share / speaker action', () => {
  const all = [
    ...menuItems(b0ss, { canReply: true, canReact: true, canRegenerate: true, canSave: true }),
    ...menuItems(mine, { canReply: true, canReactOwn: true, canEdit: true, canDelete: true }),
  ];
  assert.ok(!all.some((item) => /share|like|thumb|feedback|speak|read/i.test(item.id + item.icon)));
});

test('While B0SS is replying your messages cannot be edited or deleted', () => {
  assert.deepEqual(ids(menuItems(mine, { canReply: true })), ['reply', 'copy', 'copyMarkdown', 'select']);
});

test('A reply still streaming has no menu; an empty message has no copy options', () => {
  assert.deepEqual(menuItems({ ...b0ss, isStreaming: true }, { canReply: true }), []);
  assert.deepEqual(ids(menuItems({ ...mine, content: '  ' }, { canDelete: true })), ['delete']);
});

test('clampMenu keeps the menu inside the viewport', () => {
  const vp = { width: 400, height: 700 };
  const size = { width: 220, height: 300 };
  assert.deepEqual(clampMenu({ x: 50, y: 60 }, size, vp), { left: 50, top: 60 });
  // Near the right edge: opens to the left of the cursor
  assert.deepEqual(clampMenu({ x: 390, y: 60 }, size, vp), { left: 170, top: 60 });
  // Near the bottom: opens above the cursor
  assert.deepEqual(clampMenu({ x: 50, y: 690 }, size, vp), { left: 50, top: 390 });
  // A menu bigger than the window still starts at the margin
  const big = clampMenu({ x: 10, y: 10 }, { width: 600, height: 900 }, vp);
  assert.deepEqual(big, { left: 8, top: 8 });
  for (const x of [0, 100, 399]) for (const y of [0, 350, 699]) {
    const p = clampMenu({ x, y }, size, vp);
    assert.ok(p.left >= 8 && p.left + size.width <= vp.width - 8 + 0.5, `x ${x}`);
    assert.ok(p.top >= 8 && p.top + size.height <= vp.height - 8 + 0.5, `y ${y}`);
  }
});

test('Links, fields and selected text keep the browser menu', () => {
  assert.equal(keepNativeMenu({ isLink: true }), true);
  assert.equal(keepNativeMenu({ isEditable: true }), true);
  assert.equal(keepNativeMenu({ hasSelection: true }), true);
  assert.equal(keepNativeMenu({}), false);
});

test('Copy text drops Markdown marks but keeps code and link targets', () => {
  const md = '## Findings\n\n- **XSS** on `/search`\n- See [report](https://x.test/r)\n\n```js\nalert(1)\n```\n\n> note';
  assert.equal(markdownToText(md), 'Findings\n\n• XSS on /search\n• See report (https://x.test/r)\n\nalert(1)\n\nnote');
  assert.equal(markdownToText('a_b_c and snake_case'), 'a_b_c and snake_case');
  assert.equal(markdownToText('नमस्ते *दुनिया*'), 'नमस्ते दुनिया');
});

test('Library file name: first words, .md, safe characters', () => {
  const name = libraryFileName('## XSS on /search: reflected!', new Date('2026-12-03T12:30:00Z'));
  assert.equal(name, 'xss-on-search-reflected-2026-12-03-12-30.md');
  assert.match(libraryFileName('', new Date('2026-12-03T12:30:00Z')), /^b0ss-reply-/);
});

test('Library file name: Hindi matras survive, cap never splits a character', () => {
  const at = new Date('2026-12-03T12:30:00Z');
  // Combining marks are part of the word: stripping them turned
  // किताब हिन्दी into the unreadable क-त-ब-ह-न-द.
  assert.equal(libraryFileName('किताब हिन्दी में है', at), 'किताब-हिन्दी-में-है-2026-12-03-12-30.md');
  // A stray leading combining mark must not start a file name.
  assert.equal(libraryFileName('\u093fकिताब तैयार', at), 'किताब-तैयार-2026-12-03-12-30.md');
  // The 60-char cap lands mid astral-letter run: no lone surrogate.
  const capped = libraryFileName(`a${'\u{10428}'.repeat(40)} hello`, at);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|[\udc00-\udfff]/.test(capped.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')), capped);
  assert.ok(capped.endsWith('-2026-12-03-12-30.md'));
  // A junk clock must not throw on save.
  assert.match(libraryFileName('hello', new Date('junk')), /^hello-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.md$/);
});
