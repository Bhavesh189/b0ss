import test from 'node:test';
import assert from 'node:assert/strict';
import { chatToRestore, forgetChat, markSessionStarted, rememberChat } from '../src/features/chat/lastChat.js';

const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test('a new browser session reopens the last hunt, once', () => {
  const local = mem();
  rememberChat('chat_abc123', local);
  const session = mem();
  assert.equal(chatToRestore(local, session), 'chat_abc123');
  assert.equal(chatToRestore(local, session), null, 'New Hunt later in the session stays new');
  assert.equal(chatToRestore(local, mem()), 'chat_abc123', 'next session restores again');
});

test('a deleted hunt is forgotten; opening another route first means no jump', () => {
  const local = mem();
  rememberChat('chat_gone', local);
  forgetChat('chat_gone', local);
  assert.equal(chatToRestore(local, mem()), null);
  rememberChat('chat_x1', local);
  const session = mem();
  markSessionStarted(session);
  assert.equal(chatToRestore(local, session), null);
});

test('storage errors never break the page', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} };
  assert.equal(chatToRestore(broken, broken), null);
  assert.doesNotThrow(() => rememberChat('chat_a', broken));
});
