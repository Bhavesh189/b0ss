// Round 6 responsive sweep: production build against the local e2e API.
// 0 console errors, no horizontal overflow; phone header has no hidden Call
// button and the DP opens the sheet with Call; desktop avatar is a circle with
// step cards; Previous Hunts is an in-flow sidebar; nav icons animate on hover;
// type-anywhere puts the first key into the composer.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:4173';
const API = process.env.API || 'http://localhost:18080/v1';
const SHOTS = process.env.SHOTS;
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
const IGNORE = /accounts\.google|gsi\/client|Google sign-in could not load|fonts\.googleapis|ERR_NAME_NOT_RESOLVED|ERR_TUNNEL/;
let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails += 1;
  if (!ok || process.env.VERBOSE) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', Origin: WEB, ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), text: '' };
}
const su = await api('/auth/signup', { method: 'POST', body: { name: 'Sweep Tester', email: `sweep-${Date.now()}@example.com`, password: 'correct-horse-battery' } });
const token = su.body.token;
const chat = await api('/chats', { method: 'POST', token, body: { title: 'Recon on example.com' } });
const chatId = chat.body.id;
await fetch(`${API}/chats/${chatId}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', Origin: WEB, authorization: `Bearer ${token}` }, body: JSON.stringify({ content: 'what is recon?' }) }).then((r) => r.text());
const steps = await api(`/chats/${chatId}/steps`, { token });
check('hunt has saved steps', (steps.body?.items?.length ?? 0) >= 1, JSON.stringify(steps.body).slice(0, 160));

const sizes = [[360, 740], [375, 667], [390, 844], [414, 896], [430, 932], [768, 1024], [1024, 768], [1280, 800], [1440, 900], [667, 375], [844, 390]];
let total = 0;
for (const theme of ['light', 'dark']) {
  for (const [w, h] of sizes) {
    const phone = w <= 760;
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, hasTouch: w < 800, isMobile: w < 800 && h > w });
    await ctx.addInitScript(([t, th]) => {
      localStorage.setItem('b0ss.authToken', t);
      localStorage.setItem('b0ss.appearance', JSON.stringify({ theme: th }));
    }, [token, theme]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && !IGNORE.test(m.text()) && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(String(e)));
    for (const [name, path] of [['home', '/'], ['hunt', `/chat/${chatId}`], ['call', `/call?chat=${chatId}`]]) {
      await page.goto(WEB + path, { waitUntil: 'load' });
      await sleep(1200);
      total += 1;
      const tag = `${theme} ${w}x${h} ${name}`;
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${tag}: no horizontal overflow`, overflow <= 1, `+${overflow}px`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${theme}-${w}x${h}-${name}.png` });
      if (name === 'call') continue;
      if (phone) {
        const hidden = await page.evaluate(() => [...document.querySelectorAll('.chat-header__call')].length);
        check(`${tag}: no header Call button behind the DP on phones`, hidden === 0, `count=${hidden}`);
        const dp = page.locator('.chat-header__dock').first();
        const box = await dp.boundingBox();
        const onTop = box && (await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.chat-header__dock'), [box.x + box.width / 2, box.y + box.height / 2]));
        check(`${tag}: avatar DP visible and tappable`, !!onTop);
        if (onTop) {
          await dp.click();
          await sleep(500);
          const callInSheet = await page.evaluate(() => {
            const a = [...document.querySelectorAll('.avatar-sheet--open .avatar-sheet__actions a, .avatar-sheet--open .avatar-sheet__actions button')].find((e) => /call/i.test(e.textContent + (e.getAttribute('aria-label') || '')));
            if (!a) return false;
            const b = a.getBoundingClientRect();
            return b.width > 0 && b.bottom <= innerHeight + 1 && b.top >= 0 && b.right <= innerWidth + 1;
          });
          check(`${tag}: DP opens the sheet with Call visible`, callInSheet);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/${theme}-${w}x${h}-${name}-sheet.png` });
          await page.keyboard.press('Escape');
          await page.evaluate(() => document.querySelector('.avatar-sheet__backdrop')?.click());
          await sleep(300);
        }
      } else if (w < 1100) {
        const ok = await page.evaluate(() => {
          const a = document.querySelector('.chat-header__call');
          if (!a) return false;
          const b = a.getBoundingClientRect();
          return !!document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('.chat-header__call');
        });
        check(`${tag}: header Call visible and not covered (tablet)`, ok);
      } else {
        const circle = await page.evaluate(() => {
          const el = document.querySelector('.avatar-panel .avatar-stage--circle');
          if (!el) return null;
          const s = getComputedStyle(el);
          return { radius: s.borderRadius, w: el.getBoundingClientRect().width };
        });
        check(`${tag}: right-panel avatar is a circle`, !!circle && /50%|9999|px/.test(circle.radius), JSON.stringify(circle));
        if (name === 'hunt') {
          const cards = await page.evaluate(() => [...document.querySelectorAll('.avatar-panel .step-card')].map((c) => c.className));
          check(`${tag}: step cards after reload (saved with the hunt)`, cards.length >= 1 && cards.every((c) => /step-card--(done|error|stopped)/.test(c)), cards.join(' | '));
        }
      }
    }
    // Desktop-only interactions, once per theme at 1440
    if (w === 1440) {
      await page.goto(WEB + '/', { waitUntil: 'load' });
      await sleep(1000);
      // Previous Hunts: in-flow sidebar, pushes content
      const mainBefore = await page.evaluate(() => document.querySelector('.app-layout__main')?.getBoundingClientRect().left);
      await page.click('[aria-controls="sidebar-hunts-flyout"]');
      await sleep(600);
      const panel = await page.evaluate(() => {
        const p = document.querySelector('.hunts-panel--open');
        if (!p) return null;
        const b = p.getBoundingClientRect();
        return { w: Math.round(b.width), right: Math.round(b.right), pos: getComputedStyle(p).position, dialogs: document.querySelectorAll('[role="dialog"]:not([aria-hidden="true"])').length };
      });
      const mainAfter = await page.evaluate(() => document.querySelector('.app-layout__main')?.getBoundingClientRect().left);
      check(`${theme} 1440: Previous Hunts opens as a real sidebar beside the rail`, panel && panel.w >= 260 && panel.pos !== 'fixed' && panel.pos !== 'absolute' && mainAfter >= panel.right - 1 && mainAfter > mainBefore, JSON.stringify({ panel, mainBefore, mainAfter }));
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${theme}-1440-hunts-panel.png` });
      await page.click('[aria-controls="sidebar-hunts-flyout"]');
      await sleep(500);
      // Nav icon hover animations
      for (const anim of ['history', 'plus', 'search', 'home', 'goal', 'feed', 'library', 'armory', 'warRoom']) {
        const el = page.locator(`.sidebar [data-anim="${anim}"]`).first();
        if (!(await el.count())) { check(`${theme} icon ${anim}: present`, false); continue; }
        await el.hover();
        await sleep(120);
        const animated = await el.evaluate((node) => [...node.querySelectorAll('svg, svg *')].some((n) => getComputedStyle(n).animationName !== 'none'));
        check(`${theme} icon ${anim}: animates on hover`, animated);
        await page.mouse.move(700, 450);
      }
      // Type anywhere
      // A fresh account (the sweep account has used its free message, so its composer is the recharge card)
      const fresh = await api('/auth/signup', { method: 'POST', body: { name: 'Typer', email: `typer-${Date.now()}@example.com`, password: 'correct-horse-battery' } });
      await page.evaluate((t) => localStorage.setItem('b0ss.authToken', t), fresh.body.token);
      await ctx.addInitScript((t) => localStorage.setItem('b0ss.authToken', t), fresh.body.token);
      await page.goto(WEB + '/', { waitUntil: 'load' });
      await page.waitForSelector('#composer-input', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.type('hi');
      const typed = await page.evaluate(() => ({ v: document.querySelector('#composer-input')?.value, f: document.activeElement?.id }));
      check(`${theme} type-anywhere: first keys land in the composer`, typed.v === 'hi' && typed.f === 'composer-input', JSON.stringify(typed));
      await page.evaluate(() => document.querySelector('#composer-input')?.blur());
      await page.keyboard.press('Control+k');
      await sleep(400);
      const after = await page.evaluate(() => document.querySelector('#composer-input')?.value);
      check(`${theme} type-anywhere: Ctrl+K is not typed`, after === 'hi', after);
      await page.keyboard.press('Escape');
    }
    check(`${theme} ${w}x${h}: 0 console errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.close();
  }
}
await browser.close();
console.log(fails ? `SWEEP FAILED ${fails} checks (${total} page loads)` : `SWEEP ALL OK (${total} page loads)`);
process.exit(fails ? 1 : 0);
