/**
 * Voice-call commands + phone-like behaviour (Bhavesh, 2026-12-07):
 *  - deterministic commands, no LLM needed: hang-up ("rakh de", "bye,
 *    thanks"), mute / unmute, hold / resume, callback scheduling
 *    ("kal subah 9 baje call karna", "10 minute baad call kar"), live hunt
 *    status ("kya chal raha hai");
 *  - streaming: a two-sentence reply speaks its first sentence while the
 *    second is still generating, and the hunt keeps exactly one message;
 *  - a call summary is saved to the hunt after hang-up;
 *  - POST /calls/:id/end closes the live socket too.
 * Mock LLM + mock STT, no real keys, no real AI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { parseVoiceCommand, parseCallbackTime, formatCallbackTime, callbackConfirmLine } from '../src/services/voiceCommands.js';

process.env.ADMIN_EMAILS = 'callcmd-admin@example.com';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signupAdmin, base } = t;
const { resolveVoiceToolCalls } = await import('../src/services/voice.js');
const { Schedule } = await import('../src/db/models/ops.js');
let user;

/** Opens an authed call socket, sends utterances one per 'listening', collects frames. */
async function callSession(utterances, { untilClose = false, timeoutMs = 12000 } = {}) {
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  let chatId = null;
  const closed = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    let sent = 0;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      frames.push(msg);
      // The real client acks when a line finished playing, and speak() waits
      // for that ack: without it every reply sits on the safety timeout
      // (estimateSpeechMs * 2 + 4 s) and a two-turn test outruns its 12 s
      // budget before the hang-up even happens. Ack the last audio frame of
      // a line, or a caption the client voices itself (speak: true).
      if ((msg.type === 'audio' && msg.last !== false) || (msg.type === 'caption' && msg.speak)) {
        ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
      }
      if (msg.type === 'chat' && msg.chatId) chatId = msg.chatId;
      if (msg.type === 'state' && msg.state === 'listening') {
        if (sent < utterances.length) ws.send(JSON.stringify({ type: 'text', text: utterances[sent++] }));
        else if (!untilClose) {
          clearTimeout(timer);
          ws.close();
          resolve(null);
        }
      }
    });
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
    ws.on('error', reject);
  });
  return { frames, closed, callId: call.body.callId, chatId };
}

const assistantCaptions = (frames) => frames.filter((f) => f.type === 'caption' && f.role === 'assistant');

test('setup', async () => {
  user = await signupAdmin('Caller', 'callcmd-admin@example.com');
});

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

test('parseVoiceCommand: hang-up phrasings, loose but not chat about bye', () => {
  for (const phrase of ['call kaat de', 'call kaat de yaar', 'Call cut karo yaar', 'okay bye', 'bye, thanks', 'phone rakh de', 'rakh de', 'please hang up', 'call end karo', 'goodbye']) {
    assert.equal(parseVoiceCommand(phrase)?.kind, 'hangup', phrase);
  }
  // callfix-v2: Devanagari variants, "rakh do" / "khatam karo" / "band karo"
  // / "disconnect karo", and unanchored bye in a short turn.
  for (const phrase of ['rakh do', 'phone rakh do', 'khatam karo', 'band karo', 'disconnect karo', 'call khatam karo', 'bye yaar', 'chalo bye', 'कॉल काट दो', 'फोन रख दो', 'रख दो', 'बाय', 'अलविदा', 'कॉल बंद करो']) {
    assert.equal(parseVoiceCommand(phrase)?.kind, 'hangup', phrase);
  }
  // …but the mic and hold phrasings still win over the loose hang-up words.
  assert.equal(parseVoiceCommand('mera mic band karo')?.kind, 'mute', 'mic band karo is mute, not hang-up');
  assert.equal(parseVoiceCommand('hold pe rakh do')?.kind, 'hold', 'hold pe rakh do is hold, not hang-up');
  assert.equal(parseVoiceCommand('bye ke baad kya hota hai'), null, 'talking about bye is not hanging up');
  // Cycle 6 object/question guards: stopping the hunt is not hanging up,
  // asking what bye means is not saying bye (Roman + Devanagari).
  for (const phrase of ['hunt band karo', 'scan khatam karo', 'report band kar do', 'bye ka matlab kya hai', 'bye ka matlab', 'हंट बंद करो', 'बाय का मतलब क्या है']) {
    assert.equal(parseVoiceCommand(phrase), null, phrase);
  }
  assert.equal(parseVoiceCommand('बंद करो')?.kind, 'hangup', 'bare band karo still hangs up');
  assert.equal(parseVoiceCommand('होल्ड पे रख दो')?.kind, 'hold');
  assert.equal(parseVoiceCommand('माइक बंद करो')?.kind, 'mute');
  assert.equal(parseVoiceCommand('bhai tu kya kar sakta hai'), null);
  assert.equal(parseVoiceCommand('what is recon?'), null);
});

test('parseVoiceCommand: mute / unmute / hold / resume / status', () => {
  assert.equal(parseVoiceCommand('mute me please')?.kind, 'mute');
  assert.equal(parseVoiceCommand('mera mic band karo')?.kind, 'mute');
  assert.equal(parseVoiceCommand('unmute kar do')?.kind, 'unmute');
  assert.equal(parseVoiceCommand('mic on kar do')?.kind, 'unmute');
  assert.equal(parseVoiceCommand('hold pe rakh do')?.kind, 'hold');
  assert.equal(parseVoiceCommand('ek minute ruk jao')?.kind, 'hold');
  assert.equal(parseVoiceCommand('resume karo')?.kind, 'resume');
  assert.equal(parseVoiceCommand('wapas aao')?.kind, 'resume');
  assert.equal(parseVoiceCommand('kya chal raha hai')?.kind, 'status');
  assert.equal(parseVoiceCommand('hunt ka status kya hai')?.kind, 'status');
});

test('parseCallbackTime: relative and clock times', () => {
  const now = new Date('2026-12-07T12:48:00+05:30');
  assert.equal(parseCallbackTime('10 minute baad call kar', now).toISOString(), new Date('2026-12-07T07:28:00Z').toISOString());
  assert.equal(parseCallbackTime('call me in 10 minutes', now).toISOString(), new Date('2026-12-07T07:28:00Z').toISOString());
  assert.equal(parseCallbackTime('aadhe ghante baad call karna', now).toISOString(), new Date('2026-12-07T07:48:00Z').toISOString());
  assert.equal(parseCallbackTime('2 ghante baad call kar', now).toISOString(), new Date('2026-12-07T09:18:00Z').toISOString());
  assert.equal(parseCallbackTime('5 baje call karna', now).toISOString(), new Date('2026-12-07T11:30:00Z').toISOString(), 'next 5:00 is 17:00 today');
  assert.equal(parseCallbackTime('kal subah 9 baje call karna', now).toISOString(), new Date('2026-12-08T03:30:00Z').toISOString());
  assert.equal(parseCallbackTime('shaam 5 baje call karna', now).toISOString(), new Date('2026-12-07T11:30:00Z').toISOString());
  assert.equal(parseCallbackTime('paanch baje call karna', now).toISOString(), new Date('2026-12-07T11:30:00Z').toISOString(), 'Hindi number words work');
  assert.equal(parseCallbackTime('5 baje hunt karna', now), null, 'no "call" in it: not a callback');
  assert.equal(parseCallbackTime('bhai tu kya kar sakta hai', now), null);
  assert.equal(formatCallbackTime(new Date('2026-12-07T11:30:00Z'), 'hinglish', now), 'aaj 5:00 PM');
  assert.equal(formatCallbackTime(new Date('2026-12-08T03:30:00Z'), 'hinglish', now), 'kal 9:00 AM');
  assert.match(callbackConfirmLine(new Date('2026-12-07T11:30:00Z'), 'hinglish', now), /aaj 5:00 PM/);
});

test('resolveVoiceToolCalls: a hang-up wins over any other tool in the same reply', () => {
  const hunt = { name: 'start_hunt', arguments: '{}' };
  const bye = { name: 'end_call', arguments: '{}' };
  const mute = { name: 'mute_user', arguments: '{}' };
  assert.equal(resolveVoiceToolCalls([hunt, bye]).name, 'end_call');
  assert.equal(resolveVoiceToolCalls([hunt, mute]).name, 'mute_user');
  assert.equal(resolveVoiceToolCalls([hunt]).name, 'start_hunt');
  assert.equal(resolveVoiceToolCalls([]), null);
});

// ---------------------------------------------------------------------------
// Over the real WebSocket
// ---------------------------------------------------------------------------

test('"rakh de" hangs up (the mock LLM does not know that phrase: the parser does it)', async () => {
  const { frames, closed } = await callSession(['bhai tu kya kar sakta hai', 'rakh de'], { untilClose: true });
  const caption = assistantCaptions(frames).at(-1);
  assert.ok(caption && /bye/i.test(caption.text), 'spoke a goodbye');
  assert.ok(frames.some((f) => f.type === 'end_call'), 'end_call frame sent');
  assert.equal(closed?.code, 1000, 'socket closed cleanly');
});

test('"bye, thanks" hangs up; ordinary talk does not', async () => {
  const { frames, closed } = await callSession(['bye, thanks'], { untilClose: true });
  assert.ok(frames.some((f) => f.type === 'end_call'));
  assert.equal(closed?.code, 1000);
  const talk = await callSession(['what is recon?'], { untilClose: false });
  assert.ok(!talk.frames.some((f) => f.type === 'end_call'));
});

test('mute then unmute by voice; the call stays up', async () => {
  const { frames, closed } = await callSession(['mute me please', 'unmute kar do'], { untilClose: false });
  assert.equal(closed, null);
  const mutes = frames.filter((f) => f.type === 'mute');
  assert.deepEqual(mutes.map((m) => m.muted), [true, false]);
  assert.ok(assistantCaptions(frames).length >= 2, 'a confirmation was spoken for both');
});

test('hold: status is not answered while held; resume brings B0SS back', async () => {
  const { frames } = await callSession(['hold pe rakh do', 'kya chal raha hai', 'resume karo'], { untilClose: false });
  const holds = frames.filter((f) => f.type === 'hold');
  assert.deepEqual(holds.map((h) => h.held), [true, false]);
  const said = assistantCaptions(frames).map((c) => c.text);
  assert.equal(said.length, 2, 'only the hold and resume lines were spoken');
  assert.ok(!said.some((s) => /hunt/i.test(s)), 'the status turn got no reply while held');
});

test('callback by voice: "kal subah 9 baje call karna" schedules a reminder and confirms the time', async () => {
  const { frames, chatId } = await callSession(['kal subah 9 baje call karna'], { untilClose: false });
  const said = assistantCaptions(frames).map((c) => c.text).join(' ');
  assert.match(said, /kal 9:00 AM/i, 'confirmation states the exact time (Hinglish)');
  assert.ok(chatId, 'the call created a hunt');
  const row = await Schedule.findOne({ chatId, kind: 'reminder', status: 'active' }).sort({ createdAt: -1 }).lean();
  assert.ok(row, 'a reminder was created');
  assert.match(row.prompt, /CALL THE USER NOW/);
  const inHours = (new Date(row.nextRunAt).getTime() - Date.now()) / 3_600_000;
  assert.ok(inHours > 8 && inHours < 36, `reminder fires tomorrow morning, got ${inHours.toFixed(1)}h`);
});

test('callback by voice: "10 minute baad call kar" schedules ~10 minutes out', async () => {
  const { frames, chatId } = await callSession(['10 minute baad call kar'], { untilClose: false });
  assert.match(assistantCaptions(frames).map((c) => c.text).join(' '), /call/i);
  const row = await Schedule.findOne({ chatId, kind: 'reminder', status: 'active' }).sort({ createdAt: -1 }).lean();
  assert.ok(row, 'a reminder was created');
  const inMinutes = (new Date(row.nextRunAt).getTime() - Date.now()) / 60_000;
  assert.ok(inMinutes > 8 && inMinutes < 12, `reminder fires in ~10 minutes, got ${inMinutes.toFixed(1)}`);
});

test('status by voice: "kya chal raha hai" answers with the live hunt state', async () => {
  const { frames } = await callSession(['kya chal raha hai'], { untilClose: false });
  const said = assistantCaptions(frames).map((c) => c.text).join(' ');
  assert.match(said, /hunt/i, 'the status mentions hunts');
});

test('streaming: a two-sentence reply speaks sentence 1 first, then the rest; one message saved', async () => {
  const { frames, chatId } = await callSession(['two sentences please'], { untilClose: false });
  const said = assistantCaptions(frames);
  assert.ok(said.length >= 2, `expected two captions, got ${said.length}`);
  assert.equal(said[0].text, 'Pehli baat ye hai ki sab theek hai.');
  assert.equal(said[1].text, 'Dusri baat ye hai ki hunt chal raha hai.');
  assert.ok(chatId, 'the call created a hunt');
  const messages = await request.get(`/v1/chats/${chatId}/messages`).set(auth(user.token));
  assert.equal(messages.status, 200, JSON.stringify(messages.body).slice(0, 200));
  const replies = (messages.body.items ?? []).filter((m) => m.role === 'assistant');
  assert.equal(replies.length, 1, 'the streamed reply is saved once, whole');
  assert.equal(replies[0].content, 'Pehli baat ye hai ki sab theek hai. Dusri baat ye hai ki hunt chal raha hai.');
});

test('call summary: after hang-up the hunt keeps one summary line', async () => {
  const { chatId } = await callSession(['bhai tu kya kar sakta hai', 'rakh de'], { untilClose: true });
  assert.ok(chatId, 'the call created a hunt');
  const messages = await request.get(`/v1/chats/${chatId}/messages`).set(auth(user.token));
  assert.equal(messages.status, 200);
  const summaries = (messages.body.items ?? []).filter((m) => m.role === 'assistant' && /Call summary/i.test(m.content));
  assert.equal(summaries.length, 1, 'exactly one summary was saved');
  assert.match(summaries[0].content, /bhai tu kya kar sakta hai/);
});

test('POST /calls/:id/end closes the live socket too', async () => {
  const call = await request.post('/v1/calls').set(auth(user.token)).send({ voiceId: null });
  assert.equal(call.status, 201);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: user.token, caps: ['playback', 'eot'] }));
  await new Promise((r) => setTimeout(r, 500));
  const closed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  const ended = await request.post(`/v1/calls/${call.body.callId}/end`).set(auth(user.token)).send({});
  assert.equal(ended.status, 204, JSON.stringify(ended.body));
  assert.equal(await closed, 1000, 'the socket closed after the REST end-call');
});

test('teardown', async () => {
  await new Promise((r) => setTimeout(r, 800));
  await t.teardown();
});
