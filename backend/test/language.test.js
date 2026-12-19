/**
 * Language rule: B0SS replies in the language and script the user writes in,
 * switching when they switch (the UI itself stays English).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/setup.js';
import { detectLanguage, replyLanguageFor, callLine } from '../src/services/language.js';

const t = await setup();
const { request, auth, signup, readStream } = t;

test('detectLanguage', () => {
  const cases = {
    'Please scan the login page for XSS': 'en',
    'Is target ka recon karo bhai': 'hinglish',
    'kya scene hai': 'hinglish',
    'theek hai': 'hinglish',
    'मेरे टारगेट का स्कैन शुरू करो': 'hi',
    'do it to me': 'en',
    'Main page has a bug': 'en',
    'இந்த தளத்தை ஸ்கேன் செய்': 'ta',
    // Kanji + kana is Japanese, not Chinese (kanji alone would be zh).
    '今日は世界のテストです': 'ja',
    '東京の天気を教えてください': 'ja',
    'ｶﾀｶﾅのテスト': 'ja',
    '你好世界这是一个测试': 'zh',
  };
  for (const [text, code] of Object.entries(cases)) assert.equal(detectLanguage(text)?.code, code, text);
  assert.equal(detectLanguage('ok'), null, 'too short: caller falls back');
  assert.equal(replyLanguageFor('ok', 'hinglish').code, 'hinglish');
  assert.equal(callLine('checkIn', 'hi'), 'कुछ और बताना है? नहीं तो मैं कॉल काट दूँगा।');
  assert.equal(callLine('checkIn', 'ta'), 'Anything else? Otherwise I will hang up.');
});

test('when the client sees done, the turn job is already released', async () => {
  // Race (flaky under load): 'done' used to be emitted while the job was
  // still 'running', so a message posted right after the reply folded into
  // the finished turn and was never answered — the stream handed back the
  // old reply as the new message's answer.
  const { Job } = await import('../src/db/models/ops.js');
  const u = await signup('Release Tester');
  const chat = await request.post('/v1/chats').set(auth(u.token)).send({});
  const events = await readStream(`/v1/chats/${chat.body.id}/messages`, u.token, { body: { content: 'Please check what we have so far' } });
  assert.ok(events.find((e) => e.type === 'done'), 'turn finished');
  const job = await Job.findOne({ userId: u.user.id, chatId: chat.body.id, kind: 'turn' }).sort({ createdAt: -1 }).lean();
  assert.equal(job?.status, 'done', 'job released by the time done is seen');
});

test('chat replies follow the user, switching per message', async () => {
  const u = await signup('Lang Tester');
  const chat = await request.post('/v1/chats').set(auth(u.token)).send({});
  const send = async (content) => {
    // `done` can arrive a moment before the worker releases the job: retry a 409 briefly.
    let events;
    for (let i = 0; ; i += 1) {
      try {
        events = await readStream(`/v1/chats/${chat.body.id}/messages`, u.token, { body: { content } });
        break;
      } catch (err) {
        if (i >= 20 || !/409/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return events.find((e) => e.type === 'done')?.data.message.content;
  };
  assert.equal(await send('Please check what we have so far'), 'Done. I looked into that and recorded what I found.');
  assert.equal(await send('मुझे अब तक का सारांश बताओ'), 'हो गया। मैंने देख लिया और जो मिला वह नोट कर लिया।');
  assert.equal(await send('accha ab aage kya karna hai bhai'), 'Ho gaya bhai, maine check kar liya aur jo mila note kar liya.');
  assert.equal(await send('Thanks, now summarise it in English'), 'Done. I looked into that and recorded what I found.');
});

test('a message folded mid-turn is answered in ITS language, not the turn\'s first one', async () => {
  // Turn starts in English ("fold test one" takes a slow first step, so the
  // fold can land mid-turn); a Hindi message folded in must retarget the
  // reply language — before the fix the system prompt still said English.
  const u = await signup('Fold Lang Tester');
  const chat = await request.post('/v1/chats').set(auth(u.token)).send({});
  const chatId = chat.body.id;
  const stream = readStream(`/v1/chats/${chatId}/messages`, u.token, { body: { content: 'fold test one' }, timeoutMs: 30000 });
  const { Job } = await import('../src/db/models/ops.js');
  const waitFor = async (fn, { timeoutMs = 10000, label = 'condition' } = {}) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn().catch(() => null);
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  await waitFor(() => Job.exists({ chatId, kind: 'turn', status: 'running' }), { timeoutMs: 10000, label: 'turn running' });
  await new Promise((r) => setTimeout(r, 250));
  const extra = await request.post(`/v1/chats/${chatId}/inputs`).set(auth(u.token)).send({ content: 'मुझे अब तक क्या मिला बताओ' });
  assert.equal(extra.status, 202, JSON.stringify(extra.body));
  assert.equal(extra.body.folded, true);
  const events = await stream;
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'turn finished');
  assert.equal(done.data.message.content, 'हो गया। मैंने देख लिया और जो मिला वह नोट कर लिया।');
});

test('teardown', async () => {
  await t.teardown();
});
