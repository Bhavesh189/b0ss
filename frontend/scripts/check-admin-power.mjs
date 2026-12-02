// Admin one-click server switch check (Off -> On -> Off, no dialog, >=44px, no overflow, 0 errors).
// Run: node scripts/mock-controller.mjs & VITE_CONTROL_URL=http://localhost:8099 npx vite --port 5191 & node scripts/check-admin-power.mjs
const BASE = process.env.BASE || 'http://localhost:5191';
import { chromium } from 'playwright-core';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const b = await chromium.launch({ executablePath: exe });
const fake = 'x.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000) + 30*86400 })).toString('base64url') + '.y';
let fail = 0;
for (const [w,h] of [[1440,900],[390,844],[360,640],[844,390]]) for (const theme of ["dark","light"]) {
  const p = await b.newPage({ viewport: { width: w, height: h } });
  const errs = []; p.on('console', m => { if (m.type()==='error' && !/status of 403/.test(m.text())) errs.push(m.text()); }); p.on('pageerror', e => errs.push(String(e))); p.on('response', r => { if (r.status()>=400 && !r.url().includes('/@fs/')) errs.push('HTTP '+r.status()+' '+r.url()); });
  await p.addInitScript(([t,th]) => { localStorage.setItem('b0ss.controlToken', t); localStorage.setItem('b0ss.theme', th); }, [fake, theme]);
  await p.goto(BASE + '/admin#server', { waitUntil: 'load' });
  const sw = p.locator('.admin-power');
  await sw.waitFor({ timeout: 10000 });
  await p.waitForFunction(() => /click to start/.test(document.querySelector('.admin-power')?.textContent||''), null, { timeout: 10000 });
  const t0 = await sw.textContent();
  await sw.click();
  await p.waitForFunction(() => /click to stop/.test(document.querySelector('.admin-power')?.textContent||''), null, { timeout: 15000 });
  const t1 = await sw.textContent(); const checked = await sw.getAttribute('aria-checked');
  const modal = await p.locator('[role=dialog]').count();
  await sw.click();
  await p.waitForFunction(() => /click to start/.test(document.querySelector('.admin-power')?.textContent||''), null, { timeout: 15000 });
  const box = await sw.boundingBox(); const over = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  const ok = !errs.length && modal===0 && checked==='true' && box.height>=44 && !over;
  if (!ok) fail++;
  console.log(`${w}x${h} ${theme}: "${t0}" -> "${t1}" -> off | aria-checked=${checked} dialogs=${modal} h=${Math.round(box.height)} overflow=${over} errors=${errs.length} ${errs[0]||''} ${ok?'PASS':'FAIL'}`);
  if (w===390&&theme==='light') await p.screenshot({path:(process.env.OUT||'/tmp')+'/admin-390-light.png'});
  await p.close();
}
await b.close(); process.exit(fail?1:0);
