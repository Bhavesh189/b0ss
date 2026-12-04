/**
 * Chat-list preview after a rollback deletes a superseded reply (follow-up
 * to the voice-call fixes): deleting the reply that the preview shows must
 * refresh the preview from the remaining messages, not leave the deleted
 * text in the list until the next assistant message overwrites it.
 * Service-level test: deleteMessage is only called from the voice rollback
 * (voice.js rollbackUnspoken), and the live-sync race itself is covered by
 * voice-call-gate-race.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { createChat, addMessage, touchChat, deleteMessage, getChatRecord } = await import('../src/services/chats.js');

let user;

test('setup', async () => {
  user = await signup('Preview User', 'preview-user@example.com');
});

test('deleting the previewed reply re-derives the preview from the remaining messages', async () => {
  // The hunt as the rollback finds it: turn A ("hello") answered with a
  // reply that was saved — and previewed — before turn B superseded it.
  const chat = await createChat(user.user.id, { title: 'Voice call' });
  await addMessage(user.user.id, chat.id, { role: 'user', content: 'hello' });
  const superseded = await addMessage(user.user.id, chat.id, { role: 'assistant', content: 'Sure, I am on it.' });
  await touchChat(user.user.id, chat.id, { preview: 'Sure, I am on it.' });
  // Turn B's user message is already saved when the rollback runs.
  await addMessage(user.user.id, chat.id, { role: 'user', content: 'मेरा नाम भावेश है' });

  await deleteMessage(user.user.id, chat.id, superseded.id);

  const record = await getChatRecord(user.user.id, chat.id);
  assert.equal(record.preview, 'मेरा नाम भावेश है', 'the preview must be the last remaining message, not the deleted reply');
  // The list API the sidebar reads shows the same refreshed preview.
  const res = await request.get(`/v1/chats/${chat.id}`).set(auth(user.token));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.preview, 'मेरा नाम भावेश है');
  const list = await request.get(`/v1/chats/${chat.id}/messages`).set(auth(user.token));
  assert.ok(!list.body.items.some((m) => m.id === superseded.id), 'the rolled-back reply is gone from the message list');
});

test('deleting the only message clears the preview', async () => {
  const chat = await createChat(user.user.id, { title: 'Voice call' });
  const only = await addMessage(user.user.id, chat.id, { role: 'assistant', content: 'Sure, I am on it.' });
  await touchChat(user.user.id, chat.id, { preview: 'Sure, I am on it.' });

  await deleteMessage(user.user.id, chat.id, only.id);

  const record = await getChatRecord(user.user.id, chat.id);
  assert.equal(record.preview, '', 'no messages left, so no preview');
});

test('teardown', async () => {
  await t.teardown();
});
