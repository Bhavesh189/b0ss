// Round 8 checks (production build against the local e2e API): B0SS panel
// buttons on desktop (Call full width, then Schedule message + Hide) and the
// phone avatar sheet (big New Hunt, then one row: Call, Schedule message,
// Hide). Light + dark, no horizontal overflow, row fits a 360px screen,
// Hide really hides, 0 console errors.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4173';
const API = process.env.API || 'http://localhost:18080/v1';
const SHOTS = process.env.SHOTS;
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
const IGNORE = /402 \(Payment Required\)|accounts\.google|gsi\/client|Google sign-in could not load|fonts\.googleapis|ERR_NAME_NOT_RESOLVED|ERR_TUNNEL/;
let fails = 0;
let passes = 0;
const check = (name, ok, detail = '') => {
  if (ok) passes += 1;
  else fails += 1;
  if (!ok || process.env.VERBOSE) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', Origin: WEB, ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const user = (await api('/auth/signup', { method: 'POST', body: { name: 'Round Eight', email: `r8-${Date.now()}@example.com`, password: 'correct-horse-battery' } })).body;
await sleep(800);
const chatId = (await api('/chats', { method: 'POST', token: user.token, body: { title: 'Recon on example.com' } })).body.id;

const sizes = [[1440, 900], [414, 896], [390, 844], [360, 740]];
for (const theme of ['light', 'dark']) {
  for (const [w, h] of sizes) {
    const phone = w < 800;
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, hasTouch: phone, isMobile: phone });
    await ctx.addInitScript(([t, th]) => {
      localStorage.setItem('b0ss.authToken', t);
      localStorage.setItem('b0ss.appearance', JSON.stringify({ theme: th }));
      localStorage.removeItem('b0ss.avatarPanelOpen');
    }, [user.token, theme]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && !IGNORE.test(m.text()) && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(String(e)));
    const tag = `${theme} ${w}x${h}`;
    await page.goto(`${WEB}/chat/${chatId}`, { waitUntil: 'load' });
    await sleep(1300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(`${tag}: no horizontal overflow`, overflow <= 1, `+${overflow}px`);

    if (!phone) {
      const info = await page.evaluate(() => {
        const items = [...document.querySelectorAll('.avatar-panel__actions > *')];
        const box = document.querySelector('.avatar-panel__actions').getBoundingClientRect();
        return {
          labels: items.map((e) => e.textContent.trim()),
          rects: items.map((e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, w: b.width, h: b.height }; }),
          clipped: items.some((e) => e.querySelector('span').scrollWidth > e.querySelector('span').clientWidth + 1),
          box: { l: box.left, r: box.right },
          callBg: getComputedStyle(items[0]).backgroundColor,
        };
      });
      check(`${tag}: panel actions are Call, Schedule message, Hide`, info.labels.join('|') === 'Call|Schedule message|Hide', JSON.stringify(info.labels));
      const [call, sched, hide] = info.rects;
      check(`${tag}: Call spans the full width on top`, Math.abs(call.w - (info.box.r - info.box.l)) < 2 && call.t < sched.t, JSON.stringify(info.rects));
      check(`${tag}: Schedule message + Hide share one row`, Math.abs(sched.t - hide.t) < 1 && Math.abs(sched.h - hide.h) < 1);
      check(`${tag}: no label cut off`, !info.clipped);
      check(`${tag}: Call is filled (accent)`, !/rgba\(0, 0, 0, 0\)|transparent/.test(info.callBg), info.callBg);
      if (SHOTS) await page.locator('.avatar-panel').screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-panel.png` });
      await page.locator('.avatar-panel__action', { hasText: 'Hide' }).click();
      await sleep(300);
      check(`${tag}: Hide hides the panel, tab remains`, (await page.locator('.avatar-panel').count()) === 0 && (await page.locator('.avatar-panel-tab').count()) === 1);
      await page.locator('.avatar-panel-tab').click();
      await sleep(300);
      check(`${tag}: panel reopens`, (await page.locator('.avatar-panel').count()) === 1);
    } else {
      const dp = page.locator('.chat-header__dock').first();
      check(`${tag}: avatar DP present`, (await dp.count()) === 1);
      if (await dp.count()) {
        await dp.click();
        await sleep(600);
        const info = await page.evaluate(() => {
          const acts = document.querySelector('.avatar-sheet--open .avatar-sheet__actions');
          const hunt = acts.querySelector(':scope > .avatar-sheet__btn--hunt');
          const row = [...acts.querySelectorAll('.avatar-sheet__row > *')];
          const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
          return {
            order: [...acts.children].map((e) => e.className),
            hunt: hunt && { text: hunt.textContent.trim(), ...r(hunt) },
            row: row.map((e) => ({ text: e.textContent.trim(), ...r(e), clipped: (e.querySelector('span')?.scrollWidth ?? 0) > (e.querySelector('span')?.clientWidth ?? 0) + 1 })),
            vw: innerWidth,
            vh: innerHeight,
            panelBottom: document.querySelector('.avatar-sheet--open .avatar-sheet__panel').getBoundingClientRect().bottom,
          };
        });
        check(`${tag}: New Hunt is first and big`, info.hunt?.text === 'New Hunt' && info.hunt.h >= 50, JSON.stringify(info.hunt));
        check(`${tag}: bottom row is Call, Schedule message, Hide`, info.row.map((x) => x.text).join('|') === 'Call|Schedule message|Hide', JSON.stringify(info.row.map((x) => x.text)));
        check(`${tag}: row sits under New Hunt, one line`, info.row.every((x) => Math.abs(x.t - info.row[0].t) < 1 && x.t > info.hunt.b), JSON.stringify(info.row));
        check(`${tag}: row fits the screen, no cut labels`, info.row.every((x) => x.l >= -1 && x.r <= info.vw + 1 && x.b <= info.vh + 1 && !x.clipped), JSON.stringify(info.row));
        check(`${tag}: New Hunt as wide as the row`, Math.abs(info.hunt.w - (info.row.at(-1).r - info.row[0].l)) < 2);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-sheet.png` });
        await page.locator('.avatar-sheet__btn', { hasText: 'Hide' }).click();
        await sleep(600);
        check(`${tag}: Hide closes the sheet`, (await page.locator('.avatar-sheet--open').count()) === 0);
      }
    }
    check(`${tag}: 0 console errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.close();
  }
}
await browser.close();
console.log(`r8 checks: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
