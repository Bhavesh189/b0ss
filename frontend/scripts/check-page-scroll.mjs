// Page-scroll lock check: on the chat screen nothing but the message list
// (and the right-panel / sheet step list) may scroll. Runs against a
// production build + the local e2e API, or the live site (LIVE=1 with TOKEN
// and CHAT). Checks many window sizes and browser zoom levels: after wheel
// events over the header, the chat, the step list and the composer, and after
// sending a message (auto-scroll), the window, <html>, <body>, #root and every
// app wrapper must stay at scrollTop 0 and none may be taller than the window.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4181';
const API = process.env.API || 'http://localhost:18081/v1';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
// Live runs go through the sandbox egress proxy when one is set.
// (Chromium can't use it directly here, so live requests are relayed through Node's fetch.)
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
async function relay(ctx) {
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    if (!/^https:/.test(req.url()) || /text\/event-stream/.test(req.headers().accept || '')) return route.abort();
    try {
      const res = await fetch(req.url(), { method: req.method(), headers: req.headers(), body: req.postDataBuffer() || undefined });
      const body = Buffer.from(await res.arrayBuffer());
      const headers = Object.fromEntries(res.headers);
      delete headers['content-encoding']; delete headers['content-length'];
      await route.fulfill({ status: res.status, headers, body });
    } catch { await route.abort(); }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
let passes = 0;
const check = (name, ok, detail = '') => {
  if (ok) passes += 1; else fails += 1;
  if (!ok || process.env.VERBOSE) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', Origin: WEB, ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

let token = process.env.TOKEN;
let chatId = process.env.CHAT;
if (!token) {
  const u = (await api('/auth/signup', { method: 'POST', body: { name: 'Scroll Check', email: 'scroll-admin@example.com', password: 'correct-horse-battery' } })).body;
  token = u.token;
  await sleep(1200);
  chatId = (await api('/chats', { method: 'POST', token, body: { title: 'Long scroll check' } })).body.id;
  const base = ['Check HackerOne programs for me please', 'hi', 'Give me a long recon plan for example.com with many steps and details', 'hello', 'Explain XSS testing in detail', 'Connect Bugcrowd too', 'What did you find so far?', 'Write a detailed summary of everything', 'hi again', 'one more long answer please with lots of lines'];
  const prompts = [...base, ...base, ...base];
  for (const p of prompts) {
    const r = await api(`/chats/${chatId}/messages`, { method: 'POST', token, body: { content: p } });
    if (r.status >= 400) console.log('seed', r.status, String(JSON.stringify(r.body)).slice(0, 160));
  }
  await sleep(1500);
}

const desktop = [[1280, 720], [1366, 768], [1366, 600], [1440, 900], [1536, 864], [1920, 1080], [1280, 560]];
const zooms = [0.8, 0.9, 1, 1.1, 1.25, 1.5];
const phones = [[360, 640], [390, 844], [412, 915], [640, 360], [844, 390]];
const cases = [];
for (const [w, h] of desktop) for (const z of zooms) cases.push({ w, h, z, phone: false });
for (const [w, h] of phones) cases.push({ w, h, z: 1, phone: true });

const probe = () => {
  const allowed = (el) => el.matches('.chat-page__body, .step-log, .avatar-panel__steps, .avatar-sheet__body, [data-scroll-ok]') || el.closest('.chat-page__body, .hunt-activity, .composer textarea, .sidebar, .avatar-sheet, [role="dialog"], .avatar-panel__steps, .step-log');
  const bad = [];
  const wrappers = [document.documentElement, document.body, document.getElementById('root')];
  for (const el of document.querySelectorAll('#root *')) {
    if (el.scrollTop > 0 && !allowed(el)) bad.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} scrollTop=${el.scrollTop}`);
  }
  for (const el of wrappers) if (el.scrollTop > 0) bad.push(`${el.id || el.tagName} scrollTop=${el.scrollTop}`);
  const root = document.getElementById('root');
  const tall = [document.scrollingElement.scrollHeight - innerHeight, root.scrollHeight - root.clientHeight];
  const comp = document.querySelector('.composer, .chat-page__footer');
  const cb = comp && comp.getBoundingClientRect();
  return { bad, scrollY, tall, composerBottomGap: cb ? innerHeight - cb.bottom : null, composerVisible: cb ? cb.bottom <= innerHeight + 1 && cb.top >= 0 : false };
};

const only = process.env.ONLY ? process.env.ONLY.split(',') : null; // e.g. ONLY=1366x600,1280x560
const run = only ? cases.filter((c) => only.includes(`${c.w}x${c.h}`)) : process.env.QUICK ? cases.filter((c) => (c.z === 1 && [1366, 390].includes(c.w)) || (c.w === 1366 && c.h === 768 && c.z === 1.25)) : cases;
for (const c of run) {
  const vw = Math.round(c.w / c.z), vh = Math.round(c.h / c.z); // CSS viewport at that zoom
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: c.z, hasTouch: c.phone, isMobile: c.phone });
  await ctx.addInitScript(([t, FLY]) => { localStorage.setItem('b0ss.authToken', t); if (FLY) localStorage.setItem('b0ss.huntsPanelOpen', '1'); }, [token, !!process.env.FLYOUT]);
  if (process.env.LIVE) await relay(ctx);
  const page = await ctx.newPage();
  const tag = `${c.w}x${c.h}${c.phone ? ' phone' : ''} zoom ${Math.round(c.z * 100)}%`;
  await page.goto(chatId ? `${WEB}/chat/${chatId}` : `${WEB}/`, { waitUntil: "load" });
  await sleep(1800);
  const spots = ['.chat-page__body', '.step-log', '.composer', '.chat-header, header'];
  for (const s of spots) {
    const box = await page.locator(s).first().boundingBox().catch(() => null);
    if (!box) continue;
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 30));
    for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 1200); await sleep(40); }
    await page.mouse.wheel(0, -200);
    await sleep(80);
  }
  // Scrolls that don't come from the wheel: a card scrolled into view, the
  // composer focused by type-anywhere, code nudging the wrappers. In Chrome an
  // overflow:hidden box still moves for these; the page must not.
  await page.mouse.click(5, Math.round(vh / 2)).catch(() => {});
  await page.keyboard.type('a');
  await page.evaluate(() => {
    const last = document.querySelector('.chat-page__body .message-list > *:last-child, .chat-page__body > * > *:last-child');
    last?.scrollIntoView({ block: 'start' });
    document.querySelector('textarea')?.focus();
    for (const sel of ['#root', '.app-layout', '.app-layout__main', '.app-layout__content--chat', '.chat-page', '.avatar-panel']) {
      const el = document.querySelector(sel);
      if (el) el.scrollTop = 400;
    }
  });
  await page.keyboard.press('End').catch(() => {});
  await page.evaluate(() => { window.scrollTo(0, 99999); });
  await sleep(200);
  let r = await page.evaluate(probe);
  check(`${tag}: after wheel/scroll nothing outside the chat scrolled`, r.bad.length === 0 && r.scrollY === 0, r.bad.join(', ') + ` scrollY=${r.scrollY}`);
  check(`${tag}: page not taller than window`, r.tall[0] <= 1 && r.tall[1] <= 1, `doc+${r.tall[0]} root+${r.tall[1]}`);
  check(`${tag}: composer pinned at bottom`, r.composerVisible && r.composerBottomGap !== null && r.composerBottomGap < (c.phone ? 120 : 40), `gap=${r.composerBottomGap}`);
  // A pile of cards above the input (approvals / connect cards / queue) must
  // not push the input box off screen or let the page scroll.
  await page.evaluate(() => {
    const footer = document.querySelector('.chat-page__footer');
    if (!footer) return;
    let act = footer.querySelector('.hunt-activity');
    if (!act) { act = document.createElement('div'); act.className = 'hunt-activity'; footer.insertBefore(act, footer.querySelector('.composer')); }
    for (let i = 0; i < 10; i++) {
      const card = document.createElement('div');
      card.className = 'approval-card'; card.dataset.fake = '1';
      card.innerHTML = '<div class="approval-card__body"><p class="approval-card__title">Connect HackerOne</p><p class="approval-card__text">To list your in-scope programs for hunting</p></div>';
      act.appendChild(card);
    }
  });
  await sleep(200);
  const box2 = await page.locator('.hunt-activity').first().boundingBox().catch(() => null);
  if (box2) { await page.mouse.move(box2.x + 20, box2.y + 20); for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 900); await sleep(50); } }
  r = await page.evaluate(probe);
  const bodyH = await page.evaluate(() => document.querySelector('.chat-page__body')?.clientHeight ?? 0);
  check(`${tag}: many cards above the input — input visible, page fixed`, r.composerVisible && r.tall[1] <= 1 && r.bad.filter((b) => !b.startsWith('div.hunt-activity')).length === 0 && bodyH >= 60, `composerVisible=${r.composerVisible} root+${r.tall[1]} chatH=${bodyH} ${r.bad.join(', ')}`);
  await page.evaluate(() => document.querySelectorAll('[data-fake]').forEach((n) => n.remove()));
  if (!process.env.LIVE && c.z === 1) {
    const box = page.locator('textarea').first();
    if (await box.count()) await box.fill('scroll test ' + c.w);
    if (await box.count()) await box.press('Enter');
    await sleep(2500);
    r = await page.evaluate(probe);
    check(`${tag}: after send + auto-scroll nothing outside the chat scrolled`, r.bad.length === 0 && r.scrollY === 0 && r.tall[1] <= 1, r.bad.join(', ') + ` root+${r.tall[1]}`);
  }
  await ctx.close();
}
await browser.close();
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
