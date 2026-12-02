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
  };
  for (const [text, code] of Object.entries(cases)) assert.equal(detectLanguage(text)?.code, code, text);
  assert.equal(detectLanguage('ok'), null, 'too short: caller falls back');
  assert.equal(replyLanguageFor('ok', 'hinglish').code, 'hinglish');
  assert.equal(callLine('checkIn', 'hi'), 'कुछ और बताना है? नहीं तो मैं कॉल काट दूँगा।');
  assert.equal(callLine('checkIn', 'ta'), 'Anything else? Otherwise I will hang up.');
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

test('teardown', async () => {
  await t.teardown();
});
