// Renders the final B0SS logo (hooded head, src/components/brand/marks.jsx)
// into the static brand files in public/: favicon.svg, favicon-16/32,
// apple-touch-icon (180, on the app background), icon-192/512 (transparent),
// icon-maskable-512 and og-image.png (1200x630, the original artwork).
//   node scripts/build-brand-assets.mjs [path-to-final-logo.webp]
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const pub = path.resolve('public');
const src = fs.readFileSync('src/components/brand/marks.jsx', 'utf8');
const pick = (k) => src.match(new RegExp(`${k}: '([^']+)'`))[1];
const P = { hood: pick('hood'), rim: pick('rim'), face: pick('face'), eyeL: pick('eyeL'), eyeR: pick('eyeR') };
const COLORS = { hood: '#7b7b7d', rim: '#4b4b4e', face: '#2c2c2f', eye: '#b5ff1f' };
const BG = '#0A0A0B';
const markSvg = (extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${extra}<path fill="${COLORS.hood}" d="${P.hood}"/><path fill="${COLORS.rim}" d="${P.rim}"/><path fill="${COLORS.face}" d="${P.face}"/><path fill="${COLORS.eye}" d="${P.eyeL}"/><path fill="${COLORS.eye}" d="${P.eyeR}"/></svg>`;
fs.writeFileSync(path.join(pub, 'favicon.svg'), markSvg() + '\n');

const exe = process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined });
async function render(file, size, { bg = null, pad = 0 } = {}) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  const inner = size - pad * 2;
  await page.setContent(`<html><body style="margin:0;background:${bg ?? 'transparent'}"><div style="width:${size}px;height:${size}px;display:grid;place-items:center">${markSvg().replace('<svg ', `<svg width="${inner}" height="${inner}" `)}</div></body></html>`);
  await page.screenshot({ path: path.join(pub, file), omitBackground: !bg });
  await page.close();
}
await render('favicon-16.png', 16);
await render('favicon-32.png', 32);
await render('icon-192.png', 192, { pad: 8 });
await render('icon-512.png', 512, { pad: 20 });
await render('apple-touch-icon.png', 180, { bg: BG, pad: 22 });
await render('icon-maskable-512.png', 512, { bg: BG, pad: 96 });

// OG card: the original artwork (head + wordmark on its own dark background)
const art = process.argv[2];
if (art && fs.existsSync(art)) {
  const b64 = fs.readFileSync(art).toString('base64');
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<html><body style="margin:0;background:#0a0a0a;display:grid;place-items:center;height:630px"><img src="data:image/webp;base64,${b64}" style="height:700px;width:700px;object-fit:cover;margin-top:-10px"></body></html>`);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(pub, 'og-image.png') });
  await page.close();
}
await browser.close();
console.log('brand assets written to public/');
