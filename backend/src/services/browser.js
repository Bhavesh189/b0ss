/**
 * Per-use headless Chromium (Playwright) — launch, use, close.
 *
 * No browser process lingers: every call launches Chromium, reads one page
 * and closes it in a `finally` (plus a hard timeout that closes it even if
 * the page hangs). That matters on the 1 GB VM, where a forgotten browser
 * would eat the server's memory.
 *
 * Playwright is an OPTIONAL dependency: it is not installed in the repo
 * (the 1 GB server cannot also carry a browser download in the api image
 * yet). Until it is installed — `npm i playwright-core` plus a Chromium
 * binary, or `npx playwright install chromium` on a bigger host —
 * `isBrowserAvailable()` is false and browser_open answers with the honest
 * "not installed" note instead of failing. Scope is checked before any
 * launch, and the SSRF guard (assertPublicHost) runs inside renderPage too,
 * so a redirect to an internal address is refused.
 */
import { config } from '../config/env.js';
import { assertPublicHost, hostOf } from './scope.js';

const LAUNCH_TIMEOUT_MS = 45000;

let cachedAvailability = null;

/** Tries playwright-core first (small, no browser download), then playwright. */
export async function loadPlaywright() {
  for (const pkg of ['playwright-core', 'playwright']) {
    try {
      const mod = await import(pkg);
      if (mod?.chromium) return { chromium: mod.chromium, pkg };
    } catch {
      // not installed — try the next one
    }
  }
  return null;
}

/** { available, package? } — cached for the life of the process. */
export async function isBrowserAvailable() {
  if (cachedAvailability) return cachedAvailability;
  const found = await loadPlaywright();
  cachedAvailability = found ? { available: true, package: found.pkg } : { available: false, reason: 'Playwright is not installed on this server' };
  return cachedAvailability;
}

/** Launch options shared by every render: no sandbox (rootless containers), no /dev/shm. */
export function chromiumLaunchOptions() {
  return {
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-software-rasterizer'],
    ...(config.BROWSER_EXECUTABLE_PATH ? { executablePath: config.BROWSER_EXECUTABLE_PATH } : {}),
  };
}

/**
 * Renders one in-scope URL in a fresh headless Chromium and returns its
 * title + visible text. The browser is always closed, even on timeout.
 * Returns { ok, url, title, text } or { ok:false, error|note }.
 */
export async function renderPage({ url, waitMs = 2000 } = {}) {
  const target = String(url ?? '');
  let browser = null;
  try {
    await assertPublicHost(hostOf(target));
    const found = await loadPlaywright();
    if (!found) return { ok: false, note: 'The headless browser is not installed on this server. Use http_fetch instead.' };
    const { chromium } = found;
    const launched = chromium.launch(chromiumLaunchOptions());
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Browser launch timed out')), LAUNCH_TIMEOUT_MS);
    });
    try {
      browser = await Promise.race([launched, timeout]);
    } catch (err) {
      // The launch may still resolve later with a live browser — close it
      // then, or the Chromium leaks. (Only attached on the failure path:
      // attaching it up front would close a launch that wins the race.)
      launched.then((b) => b.close().catch(() => {})).catch(() => {});
      throw err;
    }
    const context = await browser.newContext({ userAgent: 'B0SS-Hunter/1.0 (authorised security research)' });
    const page = await context.newPage();
    const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(Math.min(Number(waitMs) || 0, 10000));
    const text = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, 20000);
    return { ok: true, url: page.url(), status: response?.status() ?? null, title: await page.title(), text };
  } catch (err) {
    return { ok: false, error: String(err.message ?? err).slice(0, 500) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
