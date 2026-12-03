// Round 7 checks (production build against the local e2e API):
// nav icons (Search flips in 3D, Armory = crossed swords, War Room = radar),
// no Search item in the rail/drawer, Previous Hunts sidebar (clean close,
// styled empty state, search box filters), B0SS panel actions (Call,
// Schedule message, Close; no Start hunt), Schedule message really saves and
// cancels, phone sheet (Call, New Hunt, Schedule message, Close), phone
// drawer account menu opens a sheet without closing the drawer, bigger
// shortcuts text on desktop; 0 console errors, no horizontal overflow.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const WEB = process.env.WEB || 'http://localhost:24173';
const API = process.env.API || 'http://localhost:28080/v1';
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
const signup = async (name, email = `r7-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`) => (await api('/auth/signup', { method: 'POST', body: { name, email, password: 'correct-horse-battery' } })).body;

// An empty account (for the empty state) and one with hunts + balance
const empty = await signup('Empty Tester');
// E2E_ADMIN_EMAIL: admins are exempt from the recharge rule, so scheduling works
const full = await signup('Round Seven', process.env.FULL_EMAIL || 'r7-admin@example.com');
await sleep(1200);
const titles = ['Recon on example.com', 'Login flow review', 'API scope check'];
const chatIds = [];
for (const title of titles) chatIds.push((await api('/chats', { method: 'POST', token: full.token, body: { title } })).body.id);

const sizes = [[1440, 900], [1280, 800], [1024, 768], [768, 1024], [390, 844], [360, 740], [667, 375]];
let total = 0;
for (const theme of ['light', 'dark']) {
  for (const [w, h] of sizes) {
    const phone = w <= 760;
    const wide = w >= 1100;
    for (const acct of [empty, full]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, hasTouch: w < 800, isMobile: w < 800 && h > w });
      await ctx.addInitScript(([t, th]) => {
        localStorage.setItem('b0ss.authToken', t);
        localStorage.setItem('b0ss.appearance', JSON.stringify({ theme: th }));
        localStorage.removeItem('b0ss.avatarPanelOpen');
      }, [acct.token, theme]);
      const page = await ctx.newPage();
      const errors = [];
      page.on('console', (m) => m.type() === 'error' && !IGNORE.test(m.text()) && errors.push(m.text()));
      page.on('pageerror', (e) => errors.push(String(e)));
      const tag = `${theme} ${w}x${h} ${acct === empty ? 'empty' : 'hunts'}`;
      const isFull = acct === full;
      const path = isFull ? `/chat/${chatIds[0]}` : '/';
      await page.goto(WEB + path, { waitUntil: 'load' });
      await sleep(1300);
      total += 1;
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`${tag}: no horizontal overflow`, overflow <= 1, `+${overflow}px`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}.png` });

      // No separate Search item anywhere in the rail / drawer
      const searchItems = await page.locator('.sidebar__search').count();
      check(`${tag}: no Search item in the sidebar`, searchItems === 0);

      // Icons: armory = swords, war room = radar
      const icons = await page.evaluate(() => ({
        swords: !!document.querySelector('.sidebar__nav [data-anim="armory"] svg .sword--a'),
        radar: !!document.querySelector('.sidebar__nav [data-anim="warRoom"] svg .radar__arm'),
      }));
      check(`${tag}: Armory icon is crossed swords`, icons.swords);
      check(`${tag}: War Room icon is the radar`, icons.radar);

      if (!phone) {
        // Hover animations run
        const armory = page.locator('.sidebar__nav [data-anim="armory"]').first();
        await armory.hover();
        await sleep(80);
        const swordAnim = await page.evaluate(() => getComputedStyle(document.querySelector('.sidebar__nav [data-anim="armory"] .sword--a')).animationName);
        check(`${tag}: Armory hover slashes the swords in`, swordAnim === 'nav-slash-a', swordAnim);
        const war = page.locator('.sidebar__nav [data-anim="warRoom"]').first();
        await war.hover();
        await sleep(80);
        const armAnim = await page.evaluate(() => getComputedStyle(document.querySelector('.sidebar__nav [data-anim="warRoom"] .radar__arm')).animationName);
        check(`${tag}: War Room hover sweeps the radar`, armAnim === 'nav-spin', armAnim);

        // Previous Hunts sidebar
        const panelOpen = await page.evaluate(() => document.querySelector('.hunts-panel')?.classList.contains('hunts-panel--open'));
        if (!panelOpen) await page.locator('.sidebar__expand').click();
        await sleep(450);
        const layoutBefore = await page.evaluate(() => document.querySelector('.sidebar__new-hunt')?.getBoundingClientRect().top);
        const close = await page.evaluate(() => {
          const b = document.querySelector('.hunts-panel--open .sidebar__flyout-close');
          return b ? { svg: b.querySelector('svg')?.getAttribute('class') || '', w: b.getBoundingClientRect().width } : null;
        });
        check(`${tag}: Previous Hunts has the new close button`, !!close && /chevrons-left/.test(close.svg) && close.w >= 28, JSON.stringify(close));
        if (!isFull) {
          const emptyState = await page.evaluate(() => {
            const c = document.querySelector('.hunts-panel--open .sidebar__empty-cta');
            if (!c) return null;
            const s = getComputedStyle(c);
            return { underline: s.textDecorationLine, border: s.borderTopStyle, h: c.getBoundingClientRect().height };
          });
          check(`${tag}: empty state is a styled button, not a bare link`, !!emptyState && emptyState.underline === 'none' && emptyState.border === 'solid' && emptyState.h >= 28, JSON.stringify(emptyState));
          check(`${tag}: no search box while there are no hunts`, (await page.locator('.hunts-panel--open .hunts-search').count()) === 0);
        } else {
          const box = page.locator('.hunts-panel--open .hunts-search input');
          check(`${tag}: search box in Previous Hunts`, (await box.count()) === 1);
          await box.fill('login');
          await sleep(150);
          const shown = await page.evaluate(() => [...document.querySelectorAll('.hunts-panel--open .sidebar__hunt-title')].map((e) => e.textContent));
          check(`${tag}: search filters hunts by title`, shown.length === 1 && /Login/.test(shown[0]), JSON.stringify(shown));
          const flip = await page.evaluate(() => getComputedStyle(document.querySelector('.hunts-panel--open .hunts-search svg')).animationName);
          check(`${tag}: search icon flips (3D) on focus`, flip === 'nav-flip', flip);
          await box.fill('zzz');
          await sleep(100);
          check(`${tag}: no-match message`, (await page.locator('.hunts-panel--open .hunts-search__none').count()) === 1);
          await box.fill('');
        }
        const layoutAfter = await page.evaluate(() => document.querySelector('.sidebar__new-hunt')?.getBoundingClientRect().top);
        check(`${tag}: rail does not jump`, layoutBefore === layoutAfter, `${layoutBefore} -> ${layoutAfter}`);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-hunts.png` });

        // Ctrl+K palette must not push the page down
        const mainTop = await page.evaluate(() => document.querySelector('main')?.getBoundingClientRect().top);
        await page.keyboard.press('Control+k');
        await sleep(600);
        const mainTop2 = await page.evaluate(() => document.querySelector('main')?.getBoundingClientRect().top);
        const railTop2 = await page.evaluate(() => document.querySelector('.sidebar__new-hunt')?.getBoundingClientRect().top);
        check(`${tag}: Ctrl+K palette does not shift the layout`, mainTop === mainTop2 && railTop2 === layoutAfter, `${mainTop}->${mainTop2}, rail ${layoutAfter}->${railTop2}`);
        await page.keyboard.press('Escape');
        await sleep(300);

        // Shortcuts dialog text bigger on desktop
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press('Shift+?');
        await sleep(400);
        const sc = await page.evaluate(() => {
          const row = document.querySelector('.shortcut-list__row');
          const k = document.querySelector('.shortcut-list .kbd');
          return row && k ? { row: parseFloat(getComputedStyle(row).fontSize), kbd: parseFloat(getComputedStyle(k).fontSize) } : null;
        });
        check(`${tag}: shortcuts dialog text is big on desktop`, !!sc && sc.row >= 16 && sc.kbd >= 14, JSON.stringify(sc));
        if (SHOTS && sc) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-shortcuts.png` });
        await page.keyboard.press('Escape');
        await sleep(300);
      }

      if (wide) {
        const actions = await page.evaluate(() => [...document.querySelectorAll('.avatar-panel__actions > *')].map((e) => e.textContent.trim()));
        check(`${tag}: panel actions are Call, Schedule message, Close`, actions.join('|') === 'Call|Schedule message|Close', JSON.stringify(actions));
        check(`${tag}: no Start hunt in the panel`, (await page.locator('.step-log__start').count()) === 0);
        const circle = await page.evaluate(() => !!document.querySelector('.avatar-panel [class*="circle"]'));
        check(`${tag}: avatar still in a circle`, circle);
        if (isFull && theme === 'light' && w === 1440) {
          // Schedule message: really saved on the server, then cancelled
          await page.locator('.avatar-panel__action', { hasText: 'Schedule message' }).click();
          await sleep(500);
          await page.locator('.schedule-msg__text').fill('Check example.com again for new subdomains');
          await page.locator('.modal footer button', { hasText: 'Schedule' }).click();
          await sleep(1200);
          const err = await page.locator('.schedule-msg__error').textContent().catch(() => '');
          const listed = await api('/scheduled-messages', { token: full.token });
          check(`${tag}: schedule message saved on the server`, listed.body?.items?.length === 1 && listed.body.items[0].chatId === chatIds[0], JSON.stringify(listed.body).slice(0, 200) + ' ' + err);
          check(`${tag}: scheduled list shows it`, (await page.locator('.schedule-msg__list li').count()) === 1);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-schedule.png` });
          await page.locator('.schedule-msg__list li button', { hasText: 'Cancel' }).click();
          await sleep(800);
          const after = await api('/scheduled-messages', { token: full.token });
          check(`${tag}: cancel removes it`, after.body?.items?.length === 0, JSON.stringify(after.body).slice(0, 120));
          await page.keyboard.press('Escape');
          await sleep(300);
        }
        if (!isFull && theme === 'light' && w === 1440) {
          // A user without balance gets the plain recharge explanation
          await page.locator('.avatar-panel__action', { hasText: 'Schedule message' }).click();
          await sleep(500);
          await page.locator('.schedule-msg__text').fill('hello later');
          await page.locator('.modal footer button', { hasText: 'Schedule' }).click();
          await sleep(900);
          const err = await page.locator('.schedule-msg__error').textContent().catch(() => '');
          check(`${tag}: no balance -> recharge message`, /recharged wallet/.test(err || ''), err);
          await page.keyboard.press('Escape');
          await sleep(300);
        }
        // Close hides, the tab brings it back
        await page.locator('.avatar-panel__action', { hasText: 'Close' }).click();
        await sleep(300);
        const closed = (await page.locator('.avatar-panel').count()) === 0 && (await page.locator('.avatar-panel-tab').count()) === 1;
        check(`${tag}: Close hides the panel, tab remains`, closed);
        await page.locator('.avatar-panel-tab').click();
        await sleep(300);
        check(`${tag}: panel reopens`, (await page.locator('.avatar-panel').count()) === 1);
      }

      if (phone && isFull) {
        // Avatar sheet buttons
        const dp = page.locator('.chat-header__dock').first();
        if (await dp.count()) {
          await dp.click();
          await sleep(500);
          const btns = await page.evaluate(() => [...document.querySelectorAll('.avatar-sheet--open .avatar-sheet__actions > *')].map((e) => e.textContent.trim()));
          check(`${tag}: sheet has Call, New Hunt, Schedule message, Close`, btns.join('|') === 'Call|New Hunt|Schedule message|Close', JSON.stringify(btns));
          const fit = await page.evaluate(() => [...document.querySelectorAll('.avatar-sheet--open .avatar-sheet__actions > *')].every((e) => { const b = e.getBoundingClientRect(); return b.bottom <= innerHeight + 1 && b.right <= innerWidth + 1 && b.left >= -1; }));
          check(`${tag}: sheet buttons fit the screen`, fit);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-sheet.png` });
          await page.locator('.avatar-sheet__btn', { hasText: 'Schedule message' }).click();
          await sleep(500);
          const dlg = await page.evaluate(() => { const d = document.querySelector('dialog[open] .schedule-msg'); if (!d) return null; const b = d.closest('.modal__panel').getBoundingClientRect(); return { w: b.width, right: b.right, vw: innerWidth }; });
          check(`${tag}: phone schedule dialog opens and fits`, !!dlg && dlg.right <= dlg.vw + 1, JSON.stringify(dlg));
          if (dlg) {
            await page.locator('.schedule-msg__text').tap();
            await page.locator('.schedule-msg__text').fill('typed on phone');
            check(`${tag}: dialog is interactive`, (await page.locator('.schedule-msg__text').inputValue()) === 'typed on phone');
          }
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-schedule.png` });
          await page.keyboard.press('Escape');
          await sleep(300);
        }
      }

      if (phone) {
        // Drawer: account button opens the account sheet and the drawer stays open
        await page.goto(WEB + '/goals', { waitUntil: 'load' });
        await sleep(900);
        const menuBtn = page.locator('.mobile-top-bar button, [aria-label="Open menu"]').first();
        await menuBtn.click();
        await sleep(500);
        const drawerOpen = () => page.evaluate(() => document.querySelector('.sidebar')?.classList.contains('sidebar--open'));
        check(`${tag}: drawer opens`, await drawerOpen());
        await page.locator('.sidebar--open .account-trigger').tap();
        await sleep(500);
        const sheet = await page.evaluate(() => {
          const p = document.querySelector('.account-sheet__panel');
          if (!p) return null;
          const b = p.getBoundingClientRect();
          return { items: [...p.querySelectorAll('.account-sheet__item')].map((e) => e.textContent.trim()), fits: b.left >= -1 && b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1 };
        });
        check(`${tag}: account tap opens the account sheet`, !!sheet && sheet.items.length >= 9, JSON.stringify(sheet));
        check(`${tag}: drawer stays open behind it`, await drawerOpen());
        check(`${tag}: account sheet fits`, !!sheet?.fits);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${tag.replace(/ /g, '_')}-account.png` });
        await page.locator('.account-sheet__backdrop').click({ position: { x: 10, y: 10 } });
        await sleep(400);
        check(`${tag}: closing the sheet keeps the drawer`, (await page.locator('.account-sheet').count()) === 0 && (await drawerOpen()));
        // An item works (Settings navigates, drawer closes after navigation)
        await page.locator('.sidebar--open .account-trigger').tap();
        await sleep(400);
        await page.locator('.account-sheet__item', { hasText: 'Settings' }).tap();
        await sleep(700);
        check(`${tag}: Settings item navigates`, /\/settings/.test(page.url()), page.url());
      }

      check(`${tag}: no console errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
      await ctx.close();
    }
  }
}
console.log(`\n${passes} passed, ${fails} failed (${total} page loads)`);
await browser.close();
process.exit(fails ? 1 : 0);
