// Regression check for the "Search / Ctrl+K blanks the app" bug (stale chunk after a deploy).
//   npm run build && npx vite preview --port 4610
//   DIST=dist/assets BASE=http://localhost:4610 node scripts/check-stale-chunk.mjs
// Opens the app, deletes the palette chunk (what a redeploy does to an open tab),
// clicks Search and checks the app is still on screen.
import { chromium } from 'playwright-core';
import fs from 'fs';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const base = process.env.BASE || 'http://localhost:4610';
const dir = process.env.DIST || 'dist/assets';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(base + '/', { waitUntil: 'networkidle' });
const chunk = fs.readdirSync(dir).find((f) => /^CommandPalette-.*\.js$/.test(f));
fs.renameSync(`${dir}/${chunk}`, `${dir}/${chunk}.gone`);
try {
  await page.locator('.sidebar__search').click();
  await page.waitForTimeout(2500);
  const ok = await page.locator('.sidebar__search').count();
  console.log(ok ? 'ok: app still rendered after a stale chunk' : 'FAIL: app went blank');
  process.exitCode = ok ? 0 : 1;
} finally {
  fs.renameSync(`${dir}/${chunk}.gone`, `${dir}/${chunk}`);
  await browser.close();
}
