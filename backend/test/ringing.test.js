/**
 * B0SS calls the user: ringing, answer (B0SS speaks first on the call),
 * decline / missed (note + update left in the hunt), "send a message",
 * on-event requests (finding / done), time-based requests (reminder), no
 * balance (message instead of ringing), Web Push fan-out and isolation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, base } = t;
const R = await import('../src/services/ringing.js');
const { User } = await import('../src/db/models/account.js');
const { Schedule } = await import('../src/db/models/ops.js');
const { readUserEvents } = await import('../src/services/userEvents.js');

let paid;
let chatId;
const messages = async (token, id) => (await request.get(`/v1/chats/${id}/messages`).set(auth(token))).body.items ?? [];

test('setup: a recharged user with a hunt', async () => {
  paid = await signup('Ring Me');
  await User.updateOne({ _id: paid.user.id }, { $set: { credits: 100000 } });
  chatId = (await request.post('/v1/chats').set(auth(paid.token)).send({})).body.id;
  assert.ok(chatId);
});

test('ringing now: live event to every tab, listed, then answered once; the call speaks the update first', async () => {
  const pushed = [];
  R.setPushSender(async (sub, payload) => pushed.push(payload));
  await request.post('/v1/push/subscribe').set(auth(paid.token)).send({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } });
  // no VAPID keys in tests: subscribing is refused, so push fan-out is checked via the hook only
  const result = await R.requestCall(paid.user.id, { chatId, reason: 'Found an IDOR', update: 'I found an IDOR on the invoices API.', when: 'now' });
  assert.equal(result.delivered, 'ringing');
  const ringId = result.ring.id;

  const events = await readUserEvents(paid.user.id, 0);
  assert.ok(events.some((e) => e.type === 'call_ringing' && e.data.call.id === ringId));
  const list = await request.get('/v1/rings').set(auth(paid.token));
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((r) => r.id), [ringId]);
  assert.equal(list.body.push.publicKey, null, 'push off without VAPID keys');

  // A second ring while one rings: sent as a message instead
  const busy = await R.requestCall(paid.user.id, { chatId, reason: 'Another', update: 'Second update', when: 'now' });
  assert.equal(busy.delivered, 'message');

  const answered = await request.post(`/v1/rings/${ringId}/answer`).set(auth(paid.token)).send({});
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.status, 'answered');
  const again = await request.post(`/v1/rings/${ringId}/answer`).set(auth(paid.token)).send({});
  assert.equal(again.status, 409, 'answered in one tab: the others cannot answer again');
  const ended = await readUserEvents(paid.user.id, 0);
  assert.ok(ended.some((e) => e.type === 'call_ring_ended' && e.data.id === ringId && e.data.status === 'answered'), 'other tabs stop ringing');

  // The call started from the incoming screen opens with the update
  const call = await request.post('/v1/calls').set(auth(paid.token)).send({ ringId });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: paid.token }));
  const deadline = Date.now() + 8000;
  while (!frames.some((f) => f.type === 'caption' && f.role === 'assistant') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  ws.close();
  const first = frames.find((f) => f.type === 'caption' && f.role === 'assistant');
  assert.equal(first?.text, 'I found an IDOR on the invoices API.');
  const saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.role === 'assistant' && m.content === 'I found an IDOR on the invoices API.'), 'the spoken update is saved in the hunt');
  // A second call with the same ring does not repeat it
  const second = await request.post('/v1/calls').set(auth(paid.token)).send({ ringId });
  assert.equal(second.status, 201);
  R.setPushSender(null);
});

test('decline leaves a missed-call note with the update; send-a-message marks it replied', async () => {
  const a = await R.requestCall(paid.user.id, { chatId, reason: 'Scan done', update: 'The scan finished with 2 open ports.', when: 'now' });
  const d = await request.post(`/v1/rings/${a.ring.id}/decline`).set(auth(paid.token)).send({});
  assert.equal(d.status, 200);
  assert.equal(d.body.status, 'declined');
  let saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.content === 'Missed call from B0SS: Scan done\n\nThe scan finished with 2 open ports.'));

  const b = await R.requestCall(paid.user.id, { chatId, reason: 'Report ready', update: 'Your report is ready.', when: 'now' });
  const rep = await request.post(`/v1/rings/${b.ring.id}/decline`).set(auth(paid.token)).send({ replied: true });
  assert.equal(rep.body.status, 'replied');
  saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.content.startsWith('B0SS called about: Report ready')));
});

test('no answer in time: missed call + note via the scheduler sweep', async () => {
  const now = new Date();
  const a = await R.requestCall(paid.user.id, { chatId, reason: 'Nobody home', update: 'Just checking in.', when: 'now' }, { now });
  const S = await import('../src/services/scheduler.js');
  await S.schedulerTick({ now: new Date(now.getTime() + 5000) });
  assert.equal((await request.get('/v1/rings').set(auth(paid.token))).body.items.length, 1, 'still ringing before the timeout');
  await S.schedulerTick({ now: new Date(now.getTime() + 31_000) });
  const row = await R.RingCall.findOne({ rid: a.ring.id }).lean();
  assert.equal(row.status, 'missed');
  const saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.content === 'Missed call from B0SS: Nobody home\n\nJust checking in.'));
  const late = await request.post(`/v1/rings/${a.ring.id}/answer`).set(auth(paid.token)).send({});
  assert.equal(late.status, 409);
});

test('missed callback: one retry reminder 15 minutes later, never twice', async () => {
  const S = await import('../src/services/scheduler.js');
  const retryReminders = () => Schedule.find({ userId: paid.user.id, kind: 'reminder', status: 'active', prompt: /one retry of a missed callback/ }).lean();
  const now = new Date();
  const a = await R.requestCall(paid.user.id, { chatId, reason: 'Callback: status at 7pm', update: 'Checking in.', when: 'now' }, { now });
  await S.schedulerTick({ now: new Date(now.getTime() + 31_000) });
  const row = await R.RingCall.findOne({ rid: a.ring.id }).lean();
  assert.equal(row.status, 'missed');
  assert.equal(row.retryUsed, true);
  const retries = await retryReminders();
  assert.equal(retries.length, 1, 'exactly one retry reminder');
  assert.match(retries[0].prompt, /CALL THE USER NOW — one retry of a missed callback about: Callback: status at 7pm/);
  assert.match(retries[0].prompt, /reason "Callback \(retry\): Callback: status at 7pm"/);
  assert.equal(retries[0].chatId, chatId);
  assert.ok(Math.abs(new Date(retries[0].nextRunAt).getTime() - (now.getTime() + 31_000 + 15 * 60_000)) < 5000, 'fires 15 minutes after the sweep');
  const saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.content === 'Missed call from B0SS: Callback: status at 7pm\n\nChecking in.'), 'missed-call note still posted');
  // Sweeping again creates no second reminder
  await R.sweepRings({ now: new Date(now.getTime() + 32_000) });
  assert.equal((await retryReminders()).length, 1);
});

test('missed callback retry: a (retry) ring and a non-callback ring get no reminder', async () => {
  const S = await import('../src/services/scheduler.js');
  const retryCount = () => Schedule.countDocuments({ userId: paid.user.id, kind: 'reminder', status: 'active', prompt: /one retry of a missed callback/ });
  assert.equal(await retryCount(), 1, 'one retry from the previous test');
  const now = new Date();
  const b = await R.requestCall(paid.user.id, { chatId, reason: 'Callback (retry): status at 7pm', update: 'Second try.', when: 'now' }, { now });
  await S.schedulerTick({ now: new Date(now.getTime() + 31_000) });
  const brow = await R.RingCall.findOne({ rid: b.ring.id }).lean();
  assert.equal(brow.status, 'missed');
  assert.equal(brow.retryUsed, false, 'a (retry) ring is never retried');
  assert.equal(await retryCount(), 1);

  const c = await R.requestCall(paid.user.id, { chatId, reason: 'Found a bug', update: 'Details.', when: 'now' }, { now: new Date(now.getTime() + 60_000) });
  await S.schedulerTick({ now: new Date(now.getTime() + 60_000 + 31_000) });
  const crow = await R.RingCall.findOne({ rid: c.ring.id }).lean();
  assert.equal(crow.status, 'missed');
  assert.equal(crow.retryUsed, false, 'a non-callback ring is never retried');
  assert.equal(await retryCount(), 1);
  const saved = await messages(paid.token, chatId);
  assert.ok(saved.some((m) => m.content === 'Missed call from B0SS: Found a bug\n\nDetails.'));
});

test('on_event: one waiting request per hunt and event, rings when the finding lands', async () => {
  const w1 = await R.requestCall(paid.user.id, { chatId, reason: 'Call me on a bug', when: 'on_event', event: 'finding' });
  const w2 = await R.requestCall(paid.user.id, { chatId, reason: 'Call me when you find a bug', when: 'on_event', event: 'finding' });
  assert.equal(w1.delivered, 'waiting');
  assert.equal(w1.ring.id, w2.ring.id, 'asking twice does not stack');
  assert.equal(await R.RingCall.countDocuments({ userId: paid.user.id, status: 'waiting' }), 1);
  // A different hunt's finding does not ring
  assert.equal(await R.fireRingEvent(paid.user.id, 'chat_other', 'finding', 'x'), null);
  const fired = await R.fireRingEvent(paid.user.id, chatId, 'finding', 'I found something: XSS (high).');
  assert.equal(fired.delivered, 'ringing');
  assert.equal(fired.ring.reason, 'Call me when you find a bug');
  assert.equal(await R.RingCall.countDocuments({ userId: paid.user.id, status: 'waiting' }), 0);
  await R.declineRing(paid.user.id, fired.ring.id);
  await assert.rejects(R.requestCall(paid.user.id, { chatId, reason: 'x', when: 'on_event', event: 'nope' }), /event must be/);
});

test('at a time: a one-time reminder that wakes the agent to call', async () => {
  const r = await R.requestCall(paid.user.id, { chatId, reason: 'Status at 7pm', when: 'at', inMinutes: 30 });
  assert.equal(r.delivered, 'scheduled');
  const row = await Schedule.findOne({ sid: r.reminderId }).lean();
  assert.equal(row.kind, 'reminder');
  assert.match(row.prompt, /CALL THE USER NOW/);
  assert.match(row.prompt, /call_user/);
});

test('no balance: no ring, the update is sent as a message', async () => {
  const broke = await signup('No Balance Ring');
  await User.updateOne({ _id: broke.user.id }, { $set: { credits: 0, freeMessagesUsed: 99 } });
  const c = (await request.post('/v1/chats').set(auth(broke.token)).send({})).body.id;
  const r = await R.requestCall(broke.user.id, { chatId: c, reason: 'Found a bug', update: 'Details here.', when: 'now' });
  assert.equal(r.delivered, 'message');
  assert.equal((await request.get('/v1/rings').set(auth(broke.token))).body.items.length, 0);
  const saved = await messages(broke.token, c);
  assert.ok(saved.some((m) => m.role === 'assistant' && m.content === 'Found a bug\n\nDetails here.'));
});

test('isolation: another user cannot see, answer or decline the ring', async () => {
  const a = await R.requestCall(paid.user.id, { chatId, reason: 'Private', update: 'Only for you.', when: 'now' });
  const other = await signup('Other Ring');
  assert.equal((await request.get('/v1/rings').set(auth(other.token))).body.items.length, 0);
  assert.equal((await request.post(`/v1/rings/${a.ring.id}/answer`).set(auth(other.token)).send({})).status, 409);
  assert.equal((await request.post(`/v1/rings/${a.ring.id}/decline`).set(auth(other.token)).send({})).status, 404);
  const c = await request.post('/v1/calls').set(auth(other.token)).send({ ringId: a.ring.id });
  assert.equal(c.status, 201);
  await R.declineRing(paid.user.id, a.ring.id);
});

test('push fan-out: subscribed browsers get the ring; gone subscriptions are dropped', async () => {
  await R.PushSubscription.create({ userId: paid.user.id, endpoint: 'https://fcm.googleapis.com/fcm/send/one', keys: { p256dh: 'p', auth: 'a' } });
  await R.PushSubscription.create({ userId: paid.user.id, endpoint: 'https://fcm.googleapis.com/fcm/send/gone', keys: { p256dh: 'p', auth: 'a' } });
  const got = [];
  R.setPushSender(async (sub, payload) => {
    if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    got.push(payload);
  });
  const a = await R.requestCall(paid.user.id, { chatId, reason: 'Push test', update: 'u', when: 'now' });
  R.setPushSender(null);
  assert.equal(got.length, 1);
  assert.equal(got[0].type, 'call');
  assert.equal(got[0].id, a.ring.id);
  assert.equal(got[0].reason, 'Push test');
  assert.equal(await R.PushSubscription.countDocuments({ endpoint: 'https://fcm.googleapis.com/fcm/send/gone' }), 0);
  await R.declineRing(paid.user.id, a.ring.id);
});

test('the agent tool is offered', async () => {
  const { buildTools } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: paid.user.id, chatId, job: null });
  const tool = tools.find((x) => x.name === 'call_user');
  assert.ok(tool);
  assert.deepEqual(tool.parameters.properties.when.enum, ['now', 'at', 'on_event']);
});

test('teardown', async () => {
  await t.teardown();
});
