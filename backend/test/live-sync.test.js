/**
 * Live sync across devices: GET /v1/events/stream delivers hunt, message and
 * settings changes made on one device to the user's other devices, with
 * resume (?after=seq) and per-user isolation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream, base } = t;

/** A "second device": an open sync stream collecting events. */
function openDevice(token, { after } = {}) {
  const controller = new AbortController();
  const events = [];
  const url = `${base}/v1/events/stream${after !== undefined ? `?after=${after}` : ''}`;
  const ready = new Promise((resolve, reject) => {
    fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(async (res) => {
        if (res.status !== 200) return reject(new Error(`status ${res.status}`));
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const type = raw.match(/^event: (.+)$/m)?.[1];
            const data = raw.match(/^data: (.+)$/m)?.[1];
            if (!type || !data) continue;
            const ev = { type, ...JSON.parse(data) };
            events.push(ev);
            if (type === 'hello') resolve();
          }
        }
      })
      .catch((err) => {
        if (err.name !== 'AbortError') reject(err);
      });
  });
  return { events, ready, close: () => controller.abort() };
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let alice;
let bob;

test('setup', async () => {
  alice = await signup('Alice Sync');
  bob = await signup('Bob Sync');
});

test('requires auth', async () => {
  const res = await fetch(`${base}/v1/events/stream`);
  assert.equal(res.status, 401);
});

test('phone does things, laptop sees them live (hunts, messages, reply, status, settings)', async () => {
  const laptop = openDevice(alice.token);
  const bobDevice = openDevice(bob.token);
  await Promise.all([laptop.ready, bobDevice.ready]);

  // "Phone": create a hunt, send a message, wait for the reply.
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({});
  const chatId = chat.body.id;
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_created' && e.chat.id === chatId), 'chat_created');

  const events = await readStream(`/v1/chats/${chatId}/messages`, alice.token, { body: { content: 'hello from my phone' } });
  assert.ok(events.some((e) => e.type === 'done'));

  const userMsg = await waitFor(() => laptop.events.find((e) => e.type === 'message_added' && e.chatId === chatId && e.message.role === 'user'), 'user message');
  assert.equal(userMsg.message.content, 'hello from my phone');
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_status' && e.chatId === chatId && e.running === true), 'running');
  await waitFor(() => laptop.events.find((e) => e.type === 'message_added' && e.chatId === chatId && e.message.role === 'assistant'), 'assistant reply');
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_status' && e.chatId === chatId && e.running === false), 'idle');
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_updated' && e.chat.id === chatId && e.chat.title), 'title update');

  // Rename + settings + delete.
  await request.patch(`/v1/chats/${chatId}`).set(auth(alice.token)).send({ title: 'Renamed on phone' });
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_updated' && e.chat.title === 'Renamed on phone'), 'rename');
  const s = await request.patch('/v1/settings').set(auth(alice.token)).send({ theme: 'dark' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  await waitFor(() => laptop.events.find((e) => e.type === 'settings_changed' && e.settings.theme === 'dark'), 'settings');
  await request.delete(`/v1/chats/${chatId}`).set(auth(alice.token));
  await waitFor(() => laptop.events.find((e) => e.type === 'chat_deleted' && e.chatId === chatId), 'delete');

  // Seqs strictly increase.
  const seqs = laptop.events.filter((e) => e.type !== 'hello').map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);

  // Bob saw none of it.
  assert.deepEqual(bobDevice.events.filter((e) => e.type !== 'hello'), []);
  laptop.close();
  bobDevice.close();
});

test('resume with ?after replays what a device missed', async () => {
  const first = openDevice(alice.token);
  await first.ready;
  const hello = first.events.find((e) => e.type === 'hello');
  first.close();
  // Changes while that device was offline.
  const c1 = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Offline one' });
  await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Offline two' });
  const back = openDevice(alice.token, { after: hello.seq });
  await back.ready;
  const created = await waitFor(() => {
    const titles = back.events.filter((e) => e.type === 'chat_created').map((e) => e.chat.title);
    return titles.length >= 2 ? titles : null;
  }, 'replay');
  assert.deepEqual(created.slice(0, 2), ['Offline one', 'Offline two']);
  assert.ok(back.events.find((e) => e.type === 'chat_created').seq > hello.seq);
  back.close();
  await request.delete(`/v1/chats/${c1.body.id}`).set(auth(alice.token));
});

test('teardown', async () => {
  await t.teardown();
});
