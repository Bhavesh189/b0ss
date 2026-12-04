// Regression check for the call screen (run against `npm run dev`):
//   npm i --no-save playwright-core && npx playwright install chromium-headless-shell
//   BASE=http://localhost:5173 npm run check:call
// Checks that call controls (mute, end, speaker) are fully inside the viewport
// and not covered by anything, at many sizes. Also checks the Call entry button on Home.
import { chromium } from 'playwright-core';
import fs from 'fs';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const base = process.env.BASE || 'http://localhost:5180';
const out = process.env.OUT;
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
const sizes = [[360, 640], [375, 667], [390, 844], [768, 1024], [1024, 768], [1440, 900], [667, 375], [844, 390], [1280, 600]];
let fail = 0;
for (const [w, h] of sizes) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto(base + '/call', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const res = await page.evaluate(() => {
    const sel = ['.call-screen__control', '.call-screen__end', '.call-screen__minimize'];
    const r = [];
    for (const s of sel) for (const el of document.querySelectorAll(s)) {
      const b = el.getBoundingClientRect();
      const inside = b.top >= 0 && b.left >= 0 && b.bottom <= innerHeight + 0.5 && b.right <= innerWidth + 0.5 && b.width > 0;
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      const hit = top && (el === top || el.contains(top));
      r.push({ s, inside, hit, bottom: Math.round(b.bottom) });
    }
    return r;
  });
  const bad = res.filter((x) => !x.inside || !x.hit);
  // Blocked / recharge-gate views show only End + minimise (2 controls):
  // a missing mute/speaker there is the gate, not a layout failure.
  const gateView = res.length === 2;
  if (bad.length || (!gateView && res.length < 4)) fail++;
  console.log(`${w}x${h} controls=${res.length}${gateView ? ' (gate view)' : ''} ${bad.length ? 'FAIL ' + JSON.stringify(bad) : 'ok'}`);
  if (out) await page.screenshot({ path: `${out}/call-${w}x${h}.png` });
  await page.close();
}
// Home has a Call entry
for (const [w, h] of [[375, 667], [1440, 900]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  const n = await page.evaluate(() => [...document.querySelectorAll('a,button')].filter((e) => /call/i.test((e.getAttribute('aria-label') || '') + e.textContent) && e.getBoundingClientRect().width > 0).length);
  console.log(`home ${w}x${h} call-entries=${n}`);
  if (!n) fail++;
  await page.close();
}
await browser.close();
console.log(fail ? `FAILED ${fail}` : 'ALL OK');
process.exit(fail ? 1 : 0);
