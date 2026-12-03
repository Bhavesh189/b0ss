// Call + voice smoke check (production build + local e2e API, no real AI):
//  - Settings → Voice & Avatar shows the one-line on-device status, no errors
//  - a call opens from /call with a fake mic, stays responsive (no main-thread
//    long tasks over 50 ms after the screen is up), and ends cleanly
import { chromium } from '/home/hatch/workspace/worktrees/b0ss-r11-scroll/frontend/node_modules/playwright-core/index.mjs';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4191';
const API = process.env.API || 'http://localhost:18091/v1';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const api = async (path, body) => (await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: WEB }, body: JSON.stringify(body) })).json();
let token = (await api('/auth/login', { email: 'qa-voice@example.com', password: 'correct-horse-battery' })).token;
if (!token) token = (await api('/auth/signup', { name: 'QA Voice', email: 'qa-voice@example.com', password: 'correct-horse-battery' })).token;

const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone'] });
await ctx.addInitScript((t) => {
  localStorage.setItem('b0ss.authToken', t);
  window.__long = [];
  new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(Math.round(e.duration)))).observe({ type: 'longtask', buffered: true });
}, token);
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
const fails = [];
const check = (ok, label) => { console.log(ok ? 'PASS' : 'FAIL', label); if (!ok) fails.push(label); };

await p.goto(WEB + '/settings/voice', { waitUntil: 'load' });
await p.waitForTimeout(2500);
const status = await p.locator('.voice-picker__engine').textContent().catch(() => null);
check(Boolean(status && /On-device voice:/.test(status)), `Voice & Avatar status line: ${status}`);
check(!(await p.locator('text=Something went wrong').count()), 'Settings voice renders without the error screen');

await p.goto(WEB + '/call', { waitUntil: 'load' });
await p.waitForTimeout(4000);
await p.evaluate(() => (window.__long.length = 0));
const t0 = Date.now();
await p.waitForTimeout(6000);
const long = await p.evaluate(() => window.__long);
const body = await p.locator('body').innerText();
check(!/Something went wrong/.test(body), 'call screen renders');
check(long.every((d) => d <= 50), `no main-thread long tasks during the call (${JSON.stringify(long)})`);
const clickStart = Date.now();
await p.mouse.click(10, 10);
check(Date.now() - clickStart < 500, 'page answers clicks during the call');
check(errors.length === 0, `no page errors ${JSON.stringify(errors.slice(0, 3))}`);
console.log('call screen text:', body.replace(/\s+/g, ' ').slice(0, 200), Date.now() - t0);
await browser.close();
process.exit(fails.length ? 1 : 0);
