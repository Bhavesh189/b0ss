// End-to-end call turn-taking check: the real production build (real
// services/rest/call.js) in headless Chromium, against the local e2e API
// (real voice WebSocket, mock LLM). Only the browser's audio devices are
// faked: SpeechRecognition (we "say" things), speechSynthesis (speaks with
// word boundaries at a fixed pace), getUserMedia + AudioContext (we set the
// mic level). No real AI, no real audio.
//   run via scripts/run-call-turns.sh (starts the API + preview in a private netns)
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4173';
const API = process.env.API || 'http://localhost:18080/v1';
const ADMIN = process.env.E2E_ADMIN_EMAIL || 'call-e2e-admin@example.com';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', Origin: WEB, ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const signup = await api('/auth/signup', { method: 'POST', body: { name: 'Call Tester', email: ADMIN, password: 'correct-horse-battery' } });
if (signup.status >= 300) throw new Error('signup ' + JSON.stringify(signup.body));
const token = signup.body.token;
await sleep(800); // e2e server marks the admin as Google-verified (unlimited turns)
const chat = await api('/chats', { method: 'POST', token, body: { title: 'Recon on example.com' } });
const chatId = chat.body?.id ?? chat.body?.chat?.id;
check('hunt created for the call', Boolean(chatId), JSON.stringify(chat.body).slice(0, 120));

const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
await ctx.addInitScript(([t]) => {
  localStorage.setItem('b0ss.authToken', t);
  const calls = (window.__calls = { utter: [], cancels: 0, rec: null, gum: null, wordMs: 400 });
  // Speech recognition we can drive
  class FakeRecognition {
    constructor() { calls.rec = this; this.live = false; }
    start() { this.live = true; }
    stop() { this.live = false; }
    abort() { this.live = false; }
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
  window.__hear = (text, isFinal) => {
    const r = calls.rec;
    if (!r || !r.live) return false;
    const result = [{ transcript: text }];
    result.isFinal = isFinal;
    r.onresult?.({ resultIndex: 0, results: [result] });
    return true;
  };
  // A voice that speaks one word per wordMs and fires boundary events
  class Utter { constructor(text) { this.text = text; this.volume = 1; } }
  window.SpeechSynthesisUtterance = Utter;
  let current = null;
  const synth = {
    getVoices: () => [{ name: 'Test Voice', lang: 'en-IN', voiceURI: 'test' }],
    speak(u) {
      current = u;
      calls.utter.push({ text: u.text, at: Date.now(), ended: false, cancelled: false });
      const rec = calls.utter.at(-1);
      const words = [...u.text.matchAll(/\S+/g)];
      words.forEach((m, i) => setTimeout(() => current === u && u.onboundary?.({ charIndex: m.index }), i * calls.wordMs));
      setTimeout(() => { if (current === u) { current = null; rec.ended = true; u.onend?.(); } }, words.length * calls.wordMs + 50);
    },
    cancel() {
      if (current) { calls.cancels += 1; calls.utter.at(-1).cancelled = true; const u = current; current = null; u.onerror?.({ error: 'interrupted' }); }
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  // Mic: a level we set
  window.__micLevel = 0.01;
  navigator.mediaDevices.getUserMedia = async (c) => { calls.gum = c; return { getTracks: () => [{ stop() {} }] }; };
  class FakeAudioContext {
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 1024, getFloatTimeDomainData(d) { d.fill(window.__micLevel); } }; }
    close() { return Promise.resolve(); }
  }
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
}, [token]);

const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && !/accounts\.google|gsi\/client|fonts\.googleapis|ERR_NAME_NOT_RESOLVED|ERR_TUNNEL/.test(m.text()) && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));
const sent = []; // frames the page sent on the voice socket
const got = []; // frames the server sent
page.on('websocket', (ws) => {
  if (!/\/voice/.test(ws.url())) return;
  ws.on('framesent', (f) => { try { sent.push({ ...JSON.parse(f.payload), at: Date.now() }); } catch { /* binary */ } });
  ws.on('framereceived', (f) => { try { got.push({ ...JSON.parse(f.payload), at: Date.now() }); } catch { /* binary */ } });
});
const waitFor = async (fn, ms = 6000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); }
  return null;
};
const texts = () => sent.filter((f) => f.type === 'text');
const lastState = () => got.filter((f) => f.type === 'state').at(-1)?.state;

await page.goto(`${WEB}/call?chat=${chatId}`, { waitUntil: 'load' });
check('call socket connects and listens', Boolean(await waitFor(() => lastState() === 'listening', 8000)), `state=${lastState()}`);
const gum = await page.evaluate(() => window.__calls.gum);
check('mic opened with echo cancellation + noise suppression + AGC', gum?.audio?.echoCancellation === true && gum.audio.noiseSuppression === true && gum.audio.autoGainControl === true, JSON.stringify(gum));
check('auth frame announces playback caps', sent.some((f) => f.type === 'auth' && f.caps?.includes('playback')));
check('no "Conversation"/"Current chat" heading', !(await page.evaluate(() => /\b(Conversation|Current chat)\b/.test(document.body.innerText))));

// 1. Live captions while the user talks
await page.evaluate(() => window.__hear('check the', false));
const partial = await waitFor(() => page.evaluate(() => document.querySelector('.call-line--partial')?.textContent ?? ''), 2000);
check('live caption shows the user speaking (interim)', /check the/.test(partial ?? ''), partial);
check('interim speech tells the server the user is still talking', sent.some((f) => f.type === 'user_speaking'));

// 2. Listen fully: two sentences with a short pause are ONE turn, sent only after the pause
const t0 = Date.now();
await page.evaluate(() => window.__hear('check the login page', true));
await sleep(500);
await page.evaluate(() => window.__hear('and then the admin panel', true));
const t1 = Date.now();
await sleep(600);
check('no turn sent while the user is mid-thought (<900 ms pause)', texts().length === 0, `sent=${texts().length} after ${Date.now() - t1} ms`);
const turn1 = await waitFor(() => texts()[0], 3000);
check('the whole utterance is sent as one turn after the pause', turn1?.text === 'check the login page and then the admin panel' && turn1.at - t1 >= 850, `${JSON.stringify(turn1?.text)} at +${turn1 ? turn1.at - t1 : '?'} ms (from start ${turn1 ? turn1.at - t0 : '?'})`);

// 3. B0SS replies by voice; typewriter follows the voice word by word
const reply = await waitFor(() => got.find((f) => f.type === 'caption' && f.role === 'assistant'), 8000);
check('B0SS reply caption arrives (device voice)', reply?.speak === true, reply?.text);
const u1 = await waitFor(() => page.evaluate(() => window.__calls.utter[0]), 2000);
check('device voice speaks the reply', u1?.text === reply?.text, u1?.text);
const typed = [];
for (let i = 0; i < 6; i++) {
  typed.push(await page.evaluate(() => document.querySelector('.call-line--typing .call-line__text > span:first-child')?.textContent?.length ?? -1));
  await sleep(250);
}
const full = reply?.text?.length ?? 0;
const grows = typed.filter((n) => n >= 0);
check('typewriter reveals the reply progressively, synced to speech', grows.length >= 3 && grows[0] < full && grows.every((n, i) => i === 0 || n >= grows[i - 1]) && grows.some((n, i) => i > 0 && n > grows[i - 1]), `lengths ${typed.join(',')} of ${full}`);
check('server waits: not "listening" while B0SS is still speaking', lastState() !== 'listening', `state=${lastState()}`);

// 4. Never hears itself: its own words picked up by the mic are dropped, and echo-level audio is not a barge-in
const before = texts().length;
await page.evaluate(() => window.__micLevel = 0.05);
await page.evaluate((r) => { window.__hear(r.split(' ').slice(0, 3).join(' '), false); window.__hear(r, true); }, reply.text);
await waitFor(() => page.evaluate(() => window.__calls.utter[0].ended), 4000);
await page.evaluate(() => window.__micLevel = 0.01);
await sleep(1300);
check('B0SS hearing its own reply is not sent as a user turn', texts().length === before, `text frames ${before} -> ${texts().length}`);
check('its own echo never triggers a barge-in', !sent.some((f) => f.type === 'barge_in') && (await page.evaluate(() => window.__calls.cancels)) === 0);
check('playback end reported, then the server listens', sent.some((f) => f.type === 'playback' && f.state === 'end') && Boolean(await waitFor(() => lastState() === 'listening', 3000)), `state=${lastState()}`);
check('typewriter shows the full reply when speech ends', (await page.evaluate(() => document.querySelector('.call-line--typing'))) === null);

// 5. Barge-in: user talks over B0SS -> its voice stops at once, it listens, then answers the new sentence
await page.evaluate(() => (window.__calls.wordMs = 700)); // a longer reply window
await page.evaluate(() => window.__hear('tell me about recon', true));
await waitFor(() => texts().length === before + 1, 3000);
const u2 = await waitFor(() => page.evaluate(() => window.__calls.utter[1]), 8000);
check('second reply starts speaking', Boolean(u2), u2?.text);
await page.evaluate(() => window.__micLevel = 0.05); // echo level while it speaks
await sleep(500);
await page.evaluate(() => window.__micLevel = 0.32); // the user starts talking over it
const barge = await waitFor(() => sent.find((f) => f.type === 'barge_in'), 2500);
const cancelled = await page.evaluate(() => window.__calls.utter[1]?.cancelled);
check('barge-in: mic level above the echo stops B0SS\'s voice at once', Boolean(barge) && cancelled === true, `cancelled=${cancelled}`);
check('barge-in: the server goes back to listening', Boolean(await waitFor(() => got.some((f) => f.type === 'state' && f.state === 'listening' && f.at >= (barge?.at ?? 0)), 3000)));
check('barge-in: the typing line stops', Boolean(await waitFor(() => page.evaluate(() => !document.querySelector('.call-line--typing')), 2000)));
await page.evaluate(() => window.__micLevel = 0.01);
const n = texts().length;
await page.evaluate(() => window.__hear('stop and check the admin login instead', true));
const turn3 = await waitFor(() => texts()[n], 3000);
check('the barge-in sentence is sent after the user finishes', turn3?.text === 'stop and check the admin login instead');
const reply3 = await waitFor(() => got.filter((f) => f.type === 'caption' && f.role === 'assistant').length >= 3, 8000);
check('…and B0SS answers it', Boolean(reply3));

// 6. Barge-in by words alone (no level spike): >=3 real words over B0SS
await waitFor(() => page.evaluate(() => window.__calls.utter.length >= 3), 4000);
const sentBarges = sent.filter((f) => f.type === 'barge_in').length;
await sleep(300);
await page.evaluate(() => window.__hear('wait wait hold on', false));
const barge2 = await waitFor(() => sent.filter((f) => f.type === 'barge_in').length > sentBarges, 2000);
check('barge-in by words: a real sentence over B0SS also stops it', Boolean(barge2) && (await page.evaluate(() => window.__calls.utter[2]?.cancelled)) === true);

// 7. The call turns are saved into the same hunt
await page.evaluate(() => window.__hear('thanks', true));
await sleep(2500);
const msgs = await api(`/chats/${chatId}/messages`, { token });
const items = msgs.body?.items ?? msgs.body?.messages ?? [];
check('call turns are saved into the same hunt', items.some((m) => /admin panel/.test(m.content ?? m.text ?? '')) && items.some((m) => m.role === 'assistant'), `${items.length} messages`);
check('no console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `FAILED ${failed}/${results.length}` : `ALL OK ${results.length}/${results.length}`);
process.exit(failed ? 1 : 0);
