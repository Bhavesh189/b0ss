// B0SS launch pass: end-to-end flows + responsive sweep against a production
// build served Pages-style (4173) and the local e2e API (18080).
//   node scripts/launch-pass.mjs   (env: WEB, API, OUT)
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4173';
const API = process.env.API || 'http://localhost:18080/v1';
const OUT = process.env.OUT || '/tmp/b0ss-launch-pass';
fs.mkdirSync(OUT, { recursive: true });
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });

// Google's SDK can't load in this sandbox (no internet): those errors are environmental.
const IGNORE = [/accounts\.google\.com/, /gsi\/client/, /Google sign-in could not load/, /ERR_TUNNEL_CONNECTION_FAILED/, /ERR_NAME_NOT_RESOLVED/, /fonts\.googleapis/];
const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', Origin: WEB, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function signup(email, name = 'Launch Tester') {
  const r = await api('/auth/signup', { method: 'POST', body: { name, email, password: 'correct-horse-battery' } });
  if (r.status >= 300) throw new Error(`signup ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

async function newPage({ w = 1440, h = 900, theme = 'dark', token } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, hasTouch: w < 800, isMobile: w < 800 && h > w });
  await ctx.addInitScript(([t, th]) => {
    if (t) localStorage.setItem('b0ss.authToken', t);
    localStorage.setItem('b0ss.appearance', JSON.stringify({ theme: th }));
  }, [token, theme]);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('console', (m) => m.type() === 'error' && !/^Failed to load resource/.test(m.text()) && !IGNORE.some((re) => re.test(m.text() + ' ' + (m.location()?.url || ''))) && page.errors.push(m.text()));
  page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message));
  // Stop aborts the reply stream on purpose; SSE /events reconnects on navigation.
  page.on('requestfailed', async (r) => {
    const url = r.url();
    // An empty 204 (e.g. POST /cancel) is reported as ERR_ABORTED after its response arrived.
    if (r.failure()?.errorText === 'net::ERR_ABORTED' && (await r.response().catch(() => null))) return;
    if (IGNORE.some((re) => re.test(url) || re.test(r.failure()?.errorText ?? '')) || url.includes('/events')) return;
    if (r.failure()?.errorText === 'net::ERR_ABORTED' && /\/messages$/.test(url)) return;
    page.errors.push('requestfailed: ' + url + ' ' + r.failure()?.errorText);
  });
  // Name the URL behind every "Failed to load resource" line. GitHub Pages can only
  // answer /chat/<id> deep links through 404.html (status 404): a known host limit.
  page.on('response', (r) => {
    if (r.status() < 400) return;
    const url = r.url();
    if (r.request().resourceType() === 'document' && /\/chat\/[^/]+$/.test(new URL(url).pathname)) {
      page.knownHostLimit = (page.knownHostLimit || 0) + 1;
      return;
    }
    page.errors.push(`http ${r.status()}: ${url}`);
  });
  return page;
}
const composer = (page) => page.getByPlaceholder('Describe a target or a task…').first();
async function send(page, text) {
  const box = composer(page);
  await box.waitFor({ timeout: 15000 });
  await box.fill(text);
  await box.press('Enter');
}
async function crashed(page) {
  return (await page.getByText('Something went wrong').count()) > 0;
}

/* ---------------- flows (desktop, dark) ---------------- */

// 1. Guest: one message, one reply, then Google is required.
try {
  const page = await newPage();
  await page.goto(WEB + '/login');
  await page.getByRole('button', { name: /Continue as guest/i }).click();
  await send(page, 'hello b0ss');
  await page.waitForURL(/\/chat\//, { timeout: 20000 });
  await page.locator('[data-role="assistant"], .message--assistant, .msg--assistant').first().waitFor({ timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const gotReply = await page.evaluate(() => document.body.innerText.length);
  await send(page, 'second message').catch(() => {});
  await page.waitForTimeout(2500);
  const gate = (await page.getByText(/Sign in with Google to keep chatting|Continue with Google|Sign in with Google first/).count()) > 0;
  record('guest: 1 message then Google gate', gate && !(await crashed(page)) && !page.errors.length, `gate=${gate} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.screenshot({ path: `${OUT}/flow-guest.png` });
  await page.context().close();
} catch (e) {
  record('guest: 1 message then Google gate', false, e.message.split('\n')[0]);
}

const user = await signup(`launch-${Date.now()}@example.com`);
const admin = await signup('admin@example.com', 'Admin Tester').catch(async () => {
  const r = await api('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct-horse-battery' } });
  return r.body;
});
// The e2e API marks E2E_ADMIN_EMAIL as Google-verified within ~0.5 s of sign-up.
await new Promise((r) => setTimeout(r, 1500));
let chatId = null;

// 2. Hunt: start (recon), live steps, finish; then resume after reload.
try {
  const page = await newPage({ token: user.token });
  await page.goto(WEB + '/');
  await send(page, 'recon http://127.0.0.1:11435/target-page');
  await page.waitForURL(/\/chat\//, { timeout: 20000 });
  chatId = page.url().split('/chat/')[1];
  await page.waitForFunction(() => /target|recon|search|fetch/i.test(document.querySelector('main')?.innerText || ''), null, { timeout: 45000 });
  await page.waitForTimeout(6000);
  const before = await page.locator('main').innerText();
  await page.reload();
  await page.waitForTimeout(4000);
  const after = await page.locator('main').innerText();
  const resumed = after.includes('recon http://127.0.0.1:11435/target-page');
  record('hunt: start + live steps + resume after reload', resumed && !(await crashed(page)) && !page.errors.length, `resumed=${resumed} len=${before.length}/${after.length} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.screenshot({ path: `${OUT}/flow-hunt.png` });
  await page.context().close();
} catch (e) {
  record('hunt: start + live steps + resume after reload', false, e.message.split('\n')[0]);
}

// 3. Hunt stop: a second account (one-message gate), stop while streaming.
try {
  const u2 = await signup(`launch-stop-${Date.now()}@example.com`);
  const page = await newPage({ token: u2.token });
  await page.goto(WEB + '/');
  await send(page, 'recon http://127.0.0.1:11435/target-page please');
  const stopBtn = page.getByRole('button', { name: /Stop reply|Stop hunt|Stop/ }).first();
  let stopped = false;
  try {
    await stopBtn.waitFor({ timeout: 8000 });
    await stopBtn.click();
    stopped = true;
  } catch {
    stopped = false;
  }
  await page.waitForTimeout(3000);
  const stillStop = await page.getByRole('button', { name: /Stop reply/ }).count();
  record('hunt: stop button', !(await crashed(page)) && !page.errors.length && stillStop === 0, `stopClicked=${stopped} stopStillVisible=${stillStop} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.context().close();
} catch (e) {
  record('hunt: stop button', false, e.message.split('\n')[0]);
}

// 4. Search (Ctrl+K and sidebar button)
try {
  const page = await newPage({ token: user.token });
  await page.goto(WEB + '/');
  await page.waitForTimeout(2500);
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(800);
  const dialog = await page.getByRole('dialog').count();
  await page.keyboard.type('recon');
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Search/ }).first().click().catch(() => {});
  await page.waitForTimeout(800);
  record('search: Ctrl+K + sidebar Search', dialog > 0 && !(await crashed(page)) && !page.errors.length, `dialog=${dialog} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.context().close();
} catch (e) {
  record('search: Ctrl+K + sidebar Search', false, e.message.split('\n')[0]);
}

// 5. Armory, Wallet/packs, See usage
try {
  const page = await newPage({ token: user.token });
  await page.goto(WEB + '/armory');
  await page.waitForTimeout(2500);
  const h1 = (await page.getByText(/HackerOne/).count()) > 0 && (await page.getByText(/Bugcrowd/).count()) > 0;
  await page.goto(WEB + '/settings/wallet');
  await page.waitForTimeout(2500);
  const wallet = await page.locator('main').innerText();
  const packs = /₹\s?99|99/.test(wallet);
  const noFake = /not set up|not available/i.test(wallet);
  await page.goto(WEB + '/');
  await page.waitForTimeout(1500);
  await page.locator('[aria-haspopup="menu"], .account-button, [data-account-trigger]').last().click().catch(() => {});
  await page.waitForTimeout(600);
  const seeUsage = await page.getByText('See usage').count();
  if (seeUsage) await page.getByText('See usage').first().click();
  await page.waitForTimeout(2000);
  const onUsage = page.url().includes('/usage');
  record('armory + wallet packs + See usage', h1 && packs && onUsage && !(await crashed(page)) && !page.errors.length, `platforms=${h1} packs=${packs} honestNoPayments=${noFake} seeUsage=${seeUsage} onUsage=${onUsage} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.context().close();
} catch (e) {
  record('armory + wallet packs + See usage', false, e.message.split('\n')[0]);
}

// 6. Admin tabs (admin@example.com is in ADMIN_EMAILS for the e2e API) + non-admin gets "not found"
try {
  const page = await newPage({ token: admin.token });
  await page.goto(WEB + '/admin');
  await page.waitForTimeout(3000);
  const tabs = [];
  for (const name of ['Overview', 'Users', 'Activity', 'Inbox', 'Feed', 'Server']) {
    const tab = page.locator('[role="tab"][id^="admin-tab-"]', { hasText: new RegExp(`^${name}$`) });
    if (await tab.count()) {
      await tab.click();
      await page.waitForTimeout(1200);
      tabs.push(name);
    }
  }
  const p2 = await newPage({ token: user.token });
  await p2.goto(WEB + '/admin');
  await p2.waitForTimeout(2500);
  const hidden = (await p2.getByText('Page not found').count()) > 0 && (await p2.getByRole('tab').count()) === 0;
  record('admin: tabs for admin, hidden for others', tabs.length === 6 && hidden && !page.errors.length && !(await crashed(page)), `tabs=${tabs.join(',')} nonAdminHidden=${hidden} errors=${page.errors.slice(0, 2).join(' | ')}`);
  await page.context().close();
  await p2.context().close();
} catch (e) {
  record('admin: tabs for admin, hidden for others', false, e.message.split('\n')[0]);
}

// 7. Feedback -> admin Inbox
try {
  const fb = await api('/support/feedback', { method: 'POST', token: user.token, body: { message: 'Launch pass test report: please ignore.' } });
  const inbox = await api('/admin/inbox', { token: admin.token });
  const found = JSON.stringify(inbox.body || '').includes('Launch pass test report');
  record('feedback lands in admin Inbox (API)', fb.status < 300 && found, `post=${fb.status} inbox=${inbox.status} found=${found}`);
} catch (e) {
  record('feedback lands in admin Inbox (API)', false, e.message);
}

/* ---------------- responsive sweep ---------------- */
const SIZES = [
  [360, 640],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1440, 900],
  [844, 390],
];
const ROUTES = ['/', '/armory', '/library', '/goals', '/feed', '/war-room', '/usage', '/settings/general', '/settings/connectors', '/settings/wallet', '/settings/armory', '/settings/permissions', '/settings/data', '/settings/voice', '/settings/help', '/settings/legal', '/legal/privacy', '/call'];
let sweepFail = 0;
const sweepNotes = [];
for (const [w, h] of SIZES) {
  for (const theme of ['dark', 'light']) {
    const page = await newPage({ w, h, theme, token: user.token });
    const list = chatId ? [...ROUTES, `/chat/${chatId}`] : ROUTES;
    for (const route of list) {
      page.errors.length = 0;
      await page.goto(WEB + route);
      await page.waitForTimeout(route === '/call' ? 2500 : 1600);
      const info = await page.evaluate(() => {
        const over = document.documentElement.scrollWidth - window.innerWidth;
        // anything sticking out to the right (ignoring intentionally hidden off-canvas panels)
        const offenders = [];
        for (const el of document.querySelectorAll('body *')) {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (r.width && r.right > window.innerWidth + 1 && cs.visibility !== 'hidden' && cs.position !== 'fixed' && !el.closest('[aria-hidden="true"],[inert]')) offenders.push((el.className && String(el.className).slice(0, 40)) || el.tagName);
          if (offenders.length > 3) break;
        }
        return { over, offenders, text: document.body.innerText.slice(0, 80) };
      });
      const isCrash = await crashed(page);
      const bad = info.over > 1 || isCrash || page.errors.length;
      if (bad) {
        sweepFail++;
        sweepNotes.push(`${w}x${h} ${theme} ${route}: over=${info.over} crash=${isCrash} errors=${page.errors.slice(0, 2).join(' | ')} offenders=${info.offenders.join(',')}`);
        await page.screenshot({ path: `${OUT}/bad-${w}x${h}-${theme}${route.replace(/\//g, '_')}.png` });
      }
    }
    await page.context().close();
  }
}
record(`responsive sweep ${SIZES.length} sizes × 2 themes × ${ROUTES.length + (chatId ? 1 : 0)} routes`, sweepFail === 0, `${sweepFail} problem pages`);
for (const n of sweepNotes.slice(0, 40)) console.log('   ' + n);

await browser.close();
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify({ results, sweepNotes }, null, 2));
process.exit(results.every((r) => r.ok) ? 0 : 1);
