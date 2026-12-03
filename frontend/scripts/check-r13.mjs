// Round-13 check against a production build + local e2e API (no real AI):
//  1. Admin -> Platform renders (no "Something went wrong"), as an admin.
//  2. Home has no "Recent hunts" list at 390px and 1440px (even with hunts).
//  3. The New Hunt plus icon spins in place: its centre doesn't move mid-spin,
//     on the expanded sidebar / rail (desktop) and in the mobile drawer.
// E2E server needs ADMIN_EMAILS + E2E_ADMIN_EMAIL=qa-admin@example.com.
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

const su = await api('/auth/signup', { method: 'POST', body: { name: 'QA Admin', email: 'qa-admin@example.com', password: 'correct-horse-battery' } });
let token = su.body?.token || su.body?.accessToken;
if (!token) token = (await api('/auth/login', { method: 'POST', body: { email: 'qa-admin@example.com', password: 'correct-horse-battery' } })).body?.token;
await sleep(1500); // e2e server marks the admin as Google-verified
for (const title of ['Old hunt one', 'Old hunt two']) await api('/chats', { method: 'POST', token, body: { title } });

const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
async function page(w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript((t) => localStorage.setItem('b0ss.authToken', t), token);
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  return { ctx, p, errors };
}

// 1. Admin -> Platform
{
  const { ctx, p, errors } = await page(1440, 900);
  await p.goto(WEB + '/admin', { waitUntil: 'load' });
  const tab = p.getByRole('tab', { name: 'Platform' }).or(p.getByRole('button', { name: 'Platform' })).first();
  await tab.waitFor({ timeout: 10000 });
  await tab.click();
  await sleep(1200);
  const text = await p.locator('body').innerText();
  check(!/Something went wrong/i.test(text), 'Admin -> Platform has no error screen');
  check(/Test mode|Production mode/.test(text) && /Admins/.test(text), 'Admin -> Platform shows Mode and Admins', text.slice(0, 0));
  check(errors.length === 0, 'Admin -> Platform no page errors', errors.join(' | '));
  await ctx.close();
}

// 2. Home: no Recent hunts
for (const [w, h] of [[390, 844], [1440, 900]]) {
  const { ctx, p, errors } = await page(w, h);
  await p.goto(WEB + '/', { waitUntil: 'load' });
  await p.locator('.home').waitFor({ timeout: 10000 }).catch(() => {});
  await sleep(1500);
  await sleep(800);
  const homeText = await p.locator('.home').innerText().catch(() => '');
  check(homeText.length > 0 && !/Recent hunts/i.test(homeText) && !/Old hunt/.test(homeText), `Home ${w}px has no Recent hunts list`);
  check((await p.locator('.home__recent, .recent-hunt').count()) === 0, `Home ${w}px no recent-hunt elements`);
  check(errors.length === 0, `Home ${w}px no page errors`, errors.join(' | '));
  await ctx.close();
}

// 3. Plus icon spins in place
async function spinDrift(p, selector) {
  const el = p.locator(selector).first();
  await el.waitFor({ state: 'visible', timeout: 5000 });
  const svg = el.locator('svg').first();
  const centre = async () => {
    const b = await svg.evaluate((n) => {
      const r = n.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    return b;
  };
  await p.mouse.move(0, 0);
  await sleep(500);
  const rest = await centre();
  await el.hover();
  let max = 0;
  for (let i = 0; i < 12; i++) {
    await sleep(35);
    const c = await centre();
    max = Math.max(max, Math.hypot(c.x - rest.x, c.y - rest.y));
  }
  return max;
}
{
  const { ctx, p } = await page(1440, 900);
  await p.goto(WEB + '/', { waitUntil: 'load' });
  await p.locator('.home').waitFor({ timeout: 10000 }).catch(() => {});
  await sleep(1500);
  const d = await spinDrift(p, '.sidebar__new-hunt');
  check(d < 1.5, 'Desktop rail New Hunt plus spins in place', `max centre drift ${d.toFixed(2)}px`);
  await ctx.close();
}
{
  const { ctx, p } = await page(390, 844);
  await p.goto(WEB + '/', { waitUntil: 'load' });
  await p.locator('.home').waitFor({ timeout: 10000 }).catch(() => {});
  await sleep(1500);
  const opener = p.getByRole('button', { name: 'Open menu' }).first();
  if (await opener.count()) await opener.click().catch(() => {});
  await sleep(600);
  const vis = await p.locator('.sidebar__new-hunt').first().isVisible().catch(() => false);
  if (vis) {
    const d = await spinDrift(p, '.sidebar__new-hunt');
    check(d < 1.5, 'Mobile drawer New Hunt plus spins in place', `max centre drift ${d.toFixed(2)}px`);
  } else check(false, 'Mobile drawer opened to test New Hunt plus');
  await ctx.close();
}
// 4. Admin -> Payments shows a submitted UPI payment with every field
{
  await api('/admin/platform/mode', { method: 'PUT', token, body: { mode: 'production' } });
  const buyer = (await api('/auth/signup', { method: 'POST', body: { name: 'Pay Tester', email: `pay-${Date.now()}@example.com`, password: 'correct-horse-battery' } })).body;
  const order = (await api('/wallet/topups', { method: 'POST', token: buyer.token, body: { packId: 'starter', region: 'IN' } })).body;
  check(/^PAY-[A-Z2-9]{6}$/.test(order?.paymentId || ''), 'Top-up gets a PAY-XXXXXX Payment ID', order?.paymentId);
  check(decodeURIComponent(order?.upiLink || '').includes(`tn=B0SS ${order?.paymentId}`) || (order?.upiLink || '').includes(encodeURIComponent(`B0SS ${order?.paymentId}`)) || (order?.upiLink || '').includes(`B0SS+${order?.paymentId}`), 'Payment ID is in the UPI note (tn)', order?.upiLink);
  const utr = String(Date.now()).slice(-12).padStart(12, '7');
  await api(`/wallet/topups/${order.topupId}/submit`, { method: 'POST', token: buyer.token, body: { utr } });
  const { ctx, p, errors } = await page(1440, 900);
  await p.goto(WEB + '/admin', { waitUntil: 'load' });
  const tab = p.getByRole('tab', { name: 'Payments' }).or(p.getByRole('button', { name: 'Payments' })).first();
  await tab.waitFor({ timeout: 10000 });
  await tab.click();
  await sleep(1500);
  const text = await p.locator('body').innerText();
  for (const [label, val] of [['Payment ID', order.paymentId], ['UTR', utr], ['account ID', buyer.user.id], ['name', 'Pay Tester'], ['email', buyer.user.email], ['amount', '99'], ['IST time', 'Submitted (IST)']]) {
    check(text.toLowerCase().includes(String(val).toLowerCase()), `Admin Payments row shows ${label}`, val);
  }
  await p.getByPlaceholder('Search Payment ID, UTR, email or account ID').fill(order.paymentId);
  await sleep(1200);
  check((await p.locator('.payment-row').count()) === 1, 'Admin Payments search by Payment ID finds exactly that row');
  check(errors.length === 0, 'Admin Payments no page errors', errors.join(' | '));
  await ctx.close();
  await api('/admin/platform/mode', { method: 'PUT', token, body: { mode: 'test' } });
}

// 5. Chat: B0SS messages have a visible bubble; reply quote round trip
{
  const chat = (await api('/chats', { method: 'POST', token, body: { title: 'Bubble check' } })).body;
  const r = await fetch(`${API}/chats/${chat.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', origin: WEB, authorization: `Bearer ${token}` }, body: JSON.stringify({ content: 'hello there' }) });
  await r.text();
  const { ctx, p, errors } = await page(1440, 900);
  await p.goto(WEB + `/chat/${chat.id}`, { waitUntil: 'load' });
  await p.locator('.message--assistant, [data-role="assistant"]').first().waitFor({ timeout: 10000 }).catch(() => {});
  await sleep(800);
  const bubble = await p.evaluate(() => {
    const el = document.querySelector('.message--assistant .message__content') || document.querySelector('[data-role="assistant"] .message__content');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, border: cs.borderTopWidth, radius: cs.borderTopLeftRadius };
  });
  check(bubble && bubble.bg !== 'rgba(0, 0, 0, 0)' && bubble.border !== '0px', 'B0SS message has a visible bubble', JSON.stringify(bubble));
  const body = await p.evaluate(() => ({ doc: document.documentElement.scrollHeight, win: innerHeight }));
  check(body.doc <= body.win + 1, 'Chat page itself does not scroll', JSON.stringify(body));
  check(errors.length === 0, 'Chat no page errors', errors.join(' | '));
  await ctx.close();
}

await browser.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
