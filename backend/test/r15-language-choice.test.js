/**
 * Language of the zero-token predefined messages + the user's name
 * (Bhavesh 2026-12-03 21:15 IST): "mene bola Infinity bolio muje",
 * "Go into dark mod", "k" got an ITALIAN recharge message, and B0SS said it
 * didn't know his name. Mock LLM; no real AI calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TEST_SIGNUP_CREDITS = '0';

const { setup } = await import('./helpers/setup.js');
const t = await setup({ startWorker: false });
const { request, auth, signup } = t;
const { chooseUserLanguage, voteFor } = await import('../src/services/rechargeText.js');
const { nameFromMessage, preferredName, rememberPreferredName } = await import('../src/services/memory.js');
const { accountNameLine } = await import('../src/services/agent.js');
const { User } = await import('../src/db/models/account.js');

// Newest first, exactly as he typed them (oldest was "mene bola…")
const HIS = ['k', 'Go into dark mod', 'mene bola Infinity bolio muje'];

test('his exact messages: Hinglish/English, never Italian', () => {
  assert.equal(voteFor('k'), null, 'one letter never decides');
  assert.equal(voteFor('Go into dark mod'), 'en');
  assert.equal(voteFor('mene bola Infinity bolio muje'), 'hinglish');
  const chosen = chooseUserLanguage(HIS, null);
  assert.ok(['hinglish', 'en'].includes(chosen), chosen);
  // Even with a bad old guess saved on the account
  for (const saved of ['it', 'es', 'pt']) assert.ok(['hinglish', 'en'].includes(chooseUserLanguage(HIS, saved)), saved);
});

test('rules: short = saved/English, Devanagari = Hindi, uncommon only when repeated', () => {
  assert.equal(chooseUserLanguage(['k'], null), 'en');
  assert.equal(chooseUserLanguage(['ok bro'], 'hinglish'), 'hinglish');
  assert.equal(chooseUserLanguage(['मेरा नाम भावेश है'], 'en'), 'hi');
  assert.equal(chooseUserLanguage(['kya scene hai bhai', 'k'], 'en'), 'hinglish');
  const once = ['Vorrei sapere se il programma è ancora attivo oggi'];
  assert.equal(chooseUserLanguage(once, 'en'), 'en', 'one Italian sentence is not enough');
  const twice = ['Vorrei sapere se il programma è ancora attivo oggi', 'Grazie mille, controlla anche il sito principale per favore'];
  assert.equal(chooseUserLanguage(twice, 'en'), 'it');
});

test('names the user types are caught (not on a call)', () => {
  assert.equal(nameFromMessage('mene bola Infinity bolio muje'), 'Infinity');
  assert.equal(nameFromMessage('my name is Bhavesh'), 'Bhavesh');
  assert.equal(nameFromMessage('mera naam Bhavesh hai'), 'Bhavesh');
  assert.equal(nameFromMessage('what is my name'), null);
  assert.equal(nameFromMessage('call me maybe later'), null);
});

test('account line always carries display name + email, and the chosen name', () => {
  const line = accountNameLine('B', { email: 'b@example.com', calledName: 'Infinity' });
  assert.match(line, /display name "B"/);
  assert.match(line, /b@example\.com/);
  assert.match(line, /Infinity/);
  assert.match(line, /never say you don't have it/);
  assert.equal(accountNameLine('', {}), '');
});

async function newChat(token) {
  const chat = await request.post('/v1/chats').set(auth(token)).send({ title: '' });
  assert.equal(chat.status, 201);
  return chat.body.id;
}

async function sendRaw(token, chatId, content) {
  const res = await fetch(`${t.base}/v1/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.headers.get('content-type')?.includes('application/json')) {
    res.body?.cancel().catch(() => {});
    return { status: res.status, body: null };
  }
  const isJson = res.headers.get('content-type')?.includes('application/json');
  const body = isJson ? await res.json() : await res.text();
  return { status: res.status, body };
}

test('out of messages: ONE predefined reply in his language, name saved', async () => {
  const { token, user } = await signup('B');
  await User.updateOne({ _id: user.id }, { $set: { freeMessagesUsed: 1_000_000_000, credits: 0, balanceMinor: 0, language: 'it' } });
  const me = (await request.get('/v1/me').set(auth(token))).body;
  assert.equal(me.needsRecharge, true, JSON.stringify({ id: user.id, access: me.access, left: me.freeMessagesLeft }));
  const chatId = await newChat(token);
  let last = null;
  for (const text of [...HIS].reverse()) last = await sendRaw(token, chatId, text);
  assert.equal(last.status, 402);
  const d = last.body.error.details;
  assert.ok(['hinglish', 'en'].includes(d.language), d.language);
  assert.doesNotMatch(d.text, /messaggio|gratuito/i);
  const list = (await request.get(`/v1/chats/${chatId}/messages`).set(auth(token))).body.items;
  const replies = list.filter((m) => m.role === 'assistant');
  assert.equal(replies.length, 3, 'one reply per blocked message');
  assert.ok(replies.every((m) => !/messaggio|gratuito/i.test(m.content)));
  // "mene bola Infinity bolio muje" was saved as the name to use
  assert.equal(await preferredName(user.id), 'Infinity');
  await rememberPreferredName(user.id, 'Bhavesh');
  assert.equal(await preferredName(user.id), 'Bhavesh', 'a new name replaces the old one');
});

test('teardown', async () => {
  await t.teardown();
});
