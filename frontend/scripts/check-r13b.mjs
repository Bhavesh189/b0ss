// Round-13 follow-up check (production build + local e2e API, no real AI):
//  1. Admin -> Platform and Health render with the EXACT JSON the live Oracle
//     server returns (served via request interception), and a broken response
//     only shows a small in-tab message, never the full-page error screen.
//  2. Desktop side panel: the panel itself is the one scroll container (full
//     height scrollbar), the step list doesn't scroll on its own.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4191';
const API = process.env.API || 'http://localhost:18091/v1';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', origin: WEB, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// Live shapes from the Oracle server, 2026-12-03 (emails/names replaced)
const LIVE_PLATFORM = { mode: 'test', testMessageLimit: 5, freeMessageLimit: 5, modeChangedAt: null, modeChangedBy: null, admins: [{ email: 'owner@example.com', name: 'Owner', active: true, owner: true, grantedBy: null, grantedAt: null }] };
const LIVE_HEALTH = {
  checkedAt: '2026-12-03T11:26:33.244Z', api: { ok: true, uptimeSec: 4, node: 'v20.20.2', rssBytes: 88932352, heapUsedBytes: 25278992 }, db: 'up', ai: { state: 'reachable', httpStatus: 200, ms: 1203 },
  host: { cpus: 2, load: [0.45, 0.36, 0.35], uptimeSec: 24673, totalBytes: 998359040, availableBytes: 563208192, swapTotalBytes: 3221221376, swapFreeBytes: 3109695488 },
  container: { limitBytes: 734003200, usedBytes: 161779712 }, disk: { totalBytes: 102888095744, freeBytes: 95455076352 },
  queue: { huntsRunning: 0, huntsQueued: 0, huntsFailed24h: 1, maxConcurrentHunts: 1 }, restarts: { last24h: 2, lastStartAt: '2026-12-03T11:08:25.948Z' }, recentErrors: [],
};

let token = (await api('/auth/login', { method: 'POST', body: { email: 'qa-admin@example.com', password: 'correct-horse-battery' } })).body?.token;
if (!token) token = (await api('/auth/signup', { method: 'POST', body: { name: 'QA Admin', email: 'qa-admin@example.com', password: 'correct-horse-battery' } })).body?.token;
await sleep(1500);

const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
async function page(w, h, routes = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript((t) => localStorage.setItem('b0ss.authToken', t), token);
  for (const [suffix, json] of Object.entries(routes)) {
    await ctx.route((url) => url.pathname.endsWith(suffix), (route) => (route.request().method() === 'GET' ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) }) : route.continue()));
  }
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  return { ctx, p, errors };
}
async function openTab(p, name) {
  await p.goto(WEB + '/admin', { waitUntil: 'load' });
  const tab = p.getByRole('tab', { name }).first();
  await tab.waitFor({ timeout: 10000 });
  await tab.click();
  await sleep(1200);
  return p.locator('body').innerText();
}

for (const [w, h] of [[1440, 900], [390, 844]]) {
  const { ctx, p, errors } = await page(w, h, { '/admin/platform': LIVE_PLATFORM, '/admin/health': LIVE_HEALTH });
  let text = await openTab(p, 'Platform');
  check(!/Something went wrong|could not load/i.test(text), `${w}px Platform (live JSON) renders`);
  check(/Test mode is on/.test(text) && /owner@example\.com/.test(text) && /Owner, set on the server/.test(text), `${w}px Platform shows mode + owner row`);
  text = await openTab(p, 'Health');
  check(!/Something went wrong|could not load/i.test(text) && /Connected/.test(text) && /0\.45 \/ 0\.36 \/ 0\.35/.test(text), `${w}px Health (live JSON) renders`);
  check(errors.length === 0, `${w}px admin tabs no page errors`, errors.join(' | '));
  await ctx.close();
}

// Garbage responses: worst case is a small in-tab message, the screen stays up
{
  const { ctx, p } = await page(1440, 900, { '/admin/platform': { admins: 'oops', mode: 42 }, '/admin/health': { host: { load: 'x' }, api: null, recentErrors: 7 } });
  let text = await openTab(p, 'Platform');
  check(!/Something went wrong/i.test(text) && /Admins/.test(text), 'Platform with a malformed response keeps the screen up');
  text = await openTab(p, 'Health');
  check(!/Something went wrong/i.test(text) && /Server health/.test(text), 'Health with a malformed response keeps the screen up');
  check(/Overview/.test(text), 'Admin tab bar still there');
  await ctx.close();
}

// Side panel scroll: one full-height scroll container
{
  const chat = (await api('/chats', { method: 'POST', token, body: { title: 'Panel scroll check' } })).body;
  const { ctx, p, errors } = await page(1440, 700);
  await p.goto(WEB + `/chat/${chat.id}`, { waitUntil: 'load' });
  await p.locator('.avatar-panel').waitFor({ timeout: 10000 }).catch(() => {});
  await sleep(600);
  const m = await p.evaluate(() => {
    const panel = document.querySelector('.avatar-panel');
    if (!panel) return null;
    const cs = getComputedStyle(panel);
    const r = panel.getBoundingClientRect();
    const main = document.querySelector('.app-layout')?.getBoundingClientRect();
    return { overflowY: cs.overflowY, top: Math.round(r.top), bottom: Math.round(r.bottom), win: innerHeight, mainTop: Math.round(main?.top ?? 0), clientH: panel.clientHeight, rectH: Math.round(r.height) };
  });
  check(m && m.overflowY === 'auto', 'Side panel itself is the scroll container', JSON.stringify(m));
  check(m && Math.abs(m.bottom - m.win) <= 1 && m.top <= m.mainTop + 1, 'Side panel (and its scrollbar track) spans the full height', JSON.stringify(m));
  // Inject a long step list to make sure only the panel scrolls
  const s = await p.evaluate(() => {
    const panel = document.querySelector('.avatar-panel');
    const ol = document.createElement('ol');
    ol.className = 'step-log';
    for (let i = 0; i < 60; i++) { const li = document.createElement('li'); li.className = 'step-card step-card--done'; li.textContent = `Step ${i}`; ol.appendChild(li); }
    panel.appendChild(ol);
    const scrolls = panel.scrollHeight > panel.clientHeight;
    const inner = getComputedStyle(ol).overflowY;
    // overflow: visible can't show a scrollbar; also the list must be its full content height
    const innerScrolls = ol.scrollHeight - ol.clientHeight > 12;
    ol.remove();
    return { scrolls, inner, innerScrolls, doc: document.documentElement.scrollHeight, win: innerHeight };
  });
  check(s.scrolls && s.inner === 'visible' && !s.innerScrolls, 'Long step list scrolls the whole panel, no short inner scrollbar', JSON.stringify(s));
  check(s.doc <= s.win + 1, 'Page itself does not scroll', JSON.stringify(s));
  check(errors.length === 0, 'Panel no page errors', errors.join(' | '));
  await ctx.close();
}

await browser.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
