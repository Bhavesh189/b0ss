// Hunt list rows: GET /chats pages, live chat_created/chat_updated events
// and create/rename answers all land in ChatsContext raw. A null row or
// object title crashed the sidebar/palette (displayChatTitle passes
// non-strings through to React), a path-like id became ROUTES.chat(id)
// navigation, duplicate ids rendered two rows for one hunt, and a truthy
// string running fabricated the live dot. chatRows coerces at the edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  chatRow, chatRows, upsertChat, mergeChatUpdate, withChatStatus, withoutChat, replaceChat,
} from '../src/features/chat/chatRows.js';

const valid = {
  id: 'chat_AbC-123_xYz', title: 'SEEK hunt', preview: 'last line',
  createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T11:00:00.000Z',
};

test('valid row exact, junk fields coerced with backend caps', () => {
  assert.deepEqual(chatRow(valid), valid);
  const row = chatRow({
    id: 'chat_ok', title: { x: 1 }, preview: ['a'],
    createdAt: 'not-a-date', updatedAt: 12345, status: 'running', running: 'yes',
    extra: 'dropped',
  });
  assert.deepEqual(row, {
    id: 'chat_ok', title: '', preview: '', createdAt: null, updatedAt: null, status: 'running',
  });
  assert.equal(chatRow({ id: 'chat_ok', title: 'x'.repeat(500) }).title.length, 200);
  assert.equal(chatRow({ id: 'chat_ok', preview: 'x'.repeat(500) }).preview.length, 120);
  assert.equal(chatRow({ id: 'chat_ok', status: 'bogus' }).status, undefined);
  assert.equal(chatRow({ id: 'chat_ok', running: true }).running, true);
});

test('no safe id, no row: path-like and junk ids never reach a route', () => {
  for (const id of [undefined, null, '', '../admin', 'a/b', 'a b', 'a?x=1', { id: 1 }, 'x'.repeat(81), '__proto__ ']) {
    assert.equal(chatRow({ id, title: 't' }), null, String(id));
  }
  assert.equal(chatRow(null), null);
  assert.equal(chatRow('chat_x'), null);
  assert.equal(chatRow([{ id: 'chat_x' }]), null);
});

test('list: non-array empty, null rows dropped, duplicates one row, capped', () => {
  assert.deepEqual(chatRows(null), []);
  assert.deepEqual(chatRows({ items: [] }), []);
  const rows = chatRows([valid, null, { ...valid, title: 'dupe' }, { id: '../x' }, { id: 'chat_b', title: 'B' }]);
  assert.deepEqual(rows.map((r) => r.id), [valid.id, 'chat_b']);
  assert.equal(rows[0].title, 'SEEK hunt');
  const many = Array.from({ length: 1500 }, (_, i) => ({ id: `chat_${i}` }));
  assert.equal(chatRows(many).length, 1000);
});

test('folds re-coerce a junk cached list and never fabricate', () => {
  const junk = [null, { id: '../admin', title: {} }, valid];
  assert.deepEqual(upsertChat(junk, { id: 'chat_new', title: 'N' }).map((r) => r.id), ['chat_new', valid.id]);
  assert.deepEqual(upsertChat(junk, { id: '../admin' }).map((r) => r.id), [valid.id]);
  // chat_updated preserves the live status the payload does not carry
  const running = [{ ...valid, status: 'running', running: true }];
  const merged = mergeChatUpdate(running, { ...valid, title: 'Renamed' });
  assert.equal(merged[0].title, 'Renamed');
  assert.equal(merged[0].status, 'running');
  // only exact true is running
  assert.equal(withChatStatus([valid], valid.id, 'yes')[0].status, 'idle');
  assert.equal(withChatStatus([valid], valid.id, true)[0].status, 'running');
  assert.deepEqual(withoutChat(junk, valid.id), []);
  assert.deepEqual(withoutChat(junk, '../admin').map((r) => r.id), [valid.id]);
  // rename answer for a different/junk hunt never replaces the row
  assert.equal(replaceChat([valid], valid.id, { id: 'chat_other', title: 'X' })[0].title, 'SEEK hunt');
  assert.equal(replaceChat([valid], valid.id, { ...valid, title: 'New' })[0].title, 'New');
});

test('ChatsContext routes every entry point through chatRows', () => {
  const src = readFileSync(new URL('../src/context/ChatsContext.jsx', import.meta.url), 'utf8');
  assert.match(src, /chatRows\(page\?\.items\)|items: chatRows/);
  assert.match(src, /upsertChat\(items, event\.chat\)/);
  assert.match(src, /mergeChatUpdate\(items, event\.chat\)/);
  assert.match(src, /withChatStatus\(items, event\.chatId, event\.running\)/);
  assert.match(src, /withoutChat\(items, event\.chatId\)/);
  assert.doesNotMatch(src, /\[event\.chat, \.\.\.items/);
});
