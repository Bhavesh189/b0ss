/**
 * Round 15 (Bhavesh's live call test, 2026-12-03 19:25 IST):
 *  - one utterance is saved once (same uid, or a near copy from a second listener)
 *  - Whisper gets his name + B0SS words as a hint; Turkish / Urdu-script
 *    lookalikes are decoded again as Hindi; Urdu users keep Urdu
 *  - whisper-large-v3 first, turbo when it rests after a 429
 *  - the old "Microsoft Mark" default is cleared so Andrew plays; a voice he
 *    picks himself is kept
 *  - the first sentence of a long reply is spoken first
 *  - the agent always knows the account's name
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.STT_PROVIDER = 'openai';
process.env.STT_BASE_URL = 'http://127.0.0.1:9/openai/v1';
process.env.STT_API_KEY = 'test-stt-key';
process.env.STT_MODEL = 'whisper-large-v3';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const stt = await import('../src/services/stt.js');
const { isDuplicateTurn } = await import('../src/services/voiceTurns.js');
const { migrateVoice } = await import('../src/services/settings.js');
const { splitFirstSentence, nameLine } = await import('../src/services/voice.js');
const { accountNameLine } = await import('../src/services/agent.js');

test('the same utterance twice is one turn; a real follow-up is not', () => {
  const at = 1_000_000;
  assert.equal(isDuplicateTurn({ text: 'Nam Gai Meera', at }, { text: 'Nam Gai Meera.', at: at + 900 }), true);
  assert.equal(isDuplicateTurn({ text: 'What is my name?', at }, { text: 'what is my name', at: at + 1800 }), true);
  assert.equal(isDuplicateTurn({ text: 'मेरा नाम भावेश है।', at }, { text: 'میرا نام بہویش ہے', at: at + 500 }), true);
  assert.equal(isDuplicateTurn({ text: 'hello', at, uid: 'u1' }, { text: 'something else', at: at + 60_000, uid: 'u1' }), true);
  assert.equal(isDuplicateTurn({ text: 'scan example.com', at }, { text: 'aur ports bhi dekho', at: at + 2000 }), false);
  assert.equal(isDuplicateTurn({ text: 'haan', at }, { text: 'haan', at: at + 9000 }), false);
  // A real next turn in another language (after B0SS answered) is never dropped
  assert.equal(isDuplicateTurn({ text: 'मेरे टारगेट का स्कैन शुरू करो', at }, { text: 'accha theek hai, aur kya mila', at: at + 2500 }), false);
  assert.equal(isDuplicateTurn({ text: 'मेरे टारगेट का स्कैन शुरू करो', at, answered: true }, { text: 'accha theek hai, aur kya mila', at: at + 800 }), false);
  // callfix-v2: an identical repeat is only a duplicate while the previous
  // turn is still unanswered — once B0SS answered it, saying the same words
  // again is a new turn, not a resend.
  assert.equal(isDuplicateTurn({ text: 'haan', at, answered: true }, { text: 'haan', at: at + 900 }), false, 'answered: the same "haan" again goes through');
  assert.equal(isDuplicateTurn({ text: 'haan', at, answered: false }, { text: 'haan', at: at + 900 }), true, 'unanswered: the same "haan" twice is one turn');
  assert.equal(isDuplicateTurn({ text: 'scan example.com', at, answered: true }, { text: 'scan example.com', at: at + 900 }), false, 'answered: a repeated question goes through');
});

test('Whisper hint: his first name and the B0SS words', () => {
  const p = stt.sttPrompt({ userLanguage: 'hinglish', userName: 'Bhavesh Sharma' });
  assert.match(p, /Bhavesh/);
  assert.match(p, /HackerOne/);
  assert.match(p, /Bugcrowd/);
  assert.ok(p.length <= 600);
});

test('language guard: Turkish / Urdu script -> Hindi again; Urdu users keep Urdu', () => {
  assert.equal(stt.languageRetry({ detected: 'turkish', text: 'Eğilin birine bekle', userLanguage: 'hinglish' }), 'hi');
  assert.equal(stt.languageRetry({ detected: 'urdu', text: 'میرا نام بہویش ہے', userLanguage: 'hi' }), 'hi');
  assert.equal(stt.languageRetry({ detected: 'hindi', text: 'मेरा नाम भावेश है', userLanguage: 'hinglish' }), null);
  assert.equal(stt.languageRetry({ detected: 'english', text: 'what is my name', userLanguage: 'en' }), null);
  assert.equal(stt.languageRetry({ detected: 'urdu', text: 'میرا نام', userLanguage: 'ur' }), null);
});

test('model rotation: large-v3 first, turbo while it rests after a 429', async () => {
  stt.resetSttModels();
  assert.deepEqual(stt.sttModels(), ['whisper-large-v3', 'whisper-large-v3-turbo']);
  const seen = [];
  stt.setSttFetch(async (url, init) => {
    const model = init.body.get('model');
    seen.push(model);
    if (model === 'whisper-large-v3') return new Response('{"error":"rate"}', { status: 429 });
    return new Response(JSON.stringify({ text: 'naam hai mera Bhavesh', language: 'hindi' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const out = await stt.transcribeAudio(Buffer.alloc(80_000, 1), { userLanguage: 'hinglish', userName: 'Bhavesh Sharma' });
  assert.equal(out.text, 'naam hai mera Bhavesh');
  assert.deepEqual(seen, ['whisper-large-v3', 'whisper-large-v3-turbo']);
  assert.deepEqual(stt.sttModels(), ['whisper-large-v3-turbo'], 'large-v3 rests after its 429');
  stt.setSttFetch(null);
  stt.resetSttModels();
});

test('the old Mark default voice is cleared (Andrew plays); a picked voice stays', () => {
  assert.equal(migrateVoice({ voiceId: 'device:Microsoft Mark - English (United States)' }).voiceId, null);
  assert.equal(migrateVoice({ voiceId: 'device:Microsoft Mark - English (United States)', voicePicked: true }).voiceId, 'device:Microsoft Mark - English (United States)');
  assert.equal(migrateVoice({ voiceId: 'edge:en-US-BrianMultilingualNeural' }).voiceId, 'edge:en-US-BrianMultilingualNeural');
});

test('a long reply speaks its first sentence first; a short one is one piece', () => {
  assert.deepEqual(splitFirstSentence('Haan Bhavesh.'), ['Haan Bhavesh.', '']);
  const long = 'Theek hai Bhavesh, main abhi scan shuru karta hoon. Pehle subdomains dekhunga, phir open ports aur login pages check karunga.';
  const [first, rest] = splitFirstSentence(long);
  assert.equal(first, 'Theek hai Bhavesh, main abhi scan shuru karta hoon.');
  assert.match(rest, /^Pehle subdomains/);
});

test('the agent knows the account name and never takes one from shaky speech', () => {
  assert.match(nameLine('Bhavesh Sharma'), /Bhavesh Sharma/);
  assert.match(nameLine('Bhavesh Sharma'), /never decide their name is something else/);
  assert.equal(nameLine(''), '');
  assert.match(accountNameLine('Bhavesh Sharma'), /Bhavesh Sharma/);
});

test('teardown', async () => {
  await t.teardown();
});
