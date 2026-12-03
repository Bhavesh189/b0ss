// README screenshots from a production build + local e2e API (test account
// "Alex Rivera", no real data). Writes ../docs/screenshots/*.png.
//   WEB=http://localhost:4191 API=http://localhost:18091/v1 node scripts/readme-shots.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = process.env.WEB || 'http://localhost:4191';
const API = process.env.API || 'http://localhost:18091/v1';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'screenshots');
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
fs.mkdirSync(OUT, { recursive: true });
const H = { 'content-type': 'application/json', origin: WEB };
const post = async (p, body, token) => (await fetch(API + p, { method: 'POST', headers: { ...H, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json().catch(() => null);

const email = `readme-${Date.now()}@example.com`;
const su = await post('/auth/signup', { name: 'Alex Rivera', email, password: 'correct-horse-battery' });
const token = su?.token;
if (!token) throw new Error('signup failed');
const chat = await post('/chats', { title: 'Recon on example.com' }, token);
for (const content of ['Map the attack surface of example.com and check TLS', 'Also look for missing security headers']) {
  await fetch(`${API}/chats/${chat.id}/messages`, { method: 'POST', headers: { ...H, authorization: `Bearer ${token}` }, body: JSON.stringify({ content }) }).then((r) => r.text());
}
await new Promise((r) => setTimeout(r, 2500));

const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
async function shot(name, w, h, route, { dark = false, scale = 2 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: scale, timezoneId: 'Asia/Kolkata', colorScheme: dark ? 'dark' : 'light' });
  await ctx.addInitScript(([t, d]) => {
    localStorage.setItem('b0ss.authToken', t);
    if (d) localStorage.setItem('b0ss.theme', 'dark');
  }, [token, dark]);
  const p = await ctx.newPage();
  await p.goto(WEB + route, { waitUntil: 'load' });
  await p.waitForTimeout(2500);
  await p.screenshot({ path: path.join(OUT, `${name}.png`) });
  await ctx.close();
  console.log('wrote', name);
}
await shot('desktop-hunt', 1440, 900, `/chat/${chat.id}`, { scale: 1 });
await shot('desktop-home', 1440, 900, '/', { scale: 1 });
await shot('mobile-home', 390, 844, '/', { scale: 2 });
await shot('mobile-hunt', 390, 844, `/chat/${chat.id}`, { scale: 2 });
await browser.close();
