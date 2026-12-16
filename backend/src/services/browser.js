/**
 * Per-use headless Chromium (Playwright) — launch, use, close.
 *
 * No browser process lingers: every call launches Chromium, uses it and
 * closes it in a `finally` (plus a hard timeout that closes it even if the
 * page hangs). That matters on the 1 GB VM, where a forgotten browser
 * would eat the server's memory.
 *
 * Two entry points:
 * - renderPage({ url }) — the original render-only path: goto + visible
 *   text. Its behaviour is unchanged.
 * - interactWithPage({ url, steps, checkScope }) — multi-step interaction
 *   for authenticated in-scope flows: click, fill/type, press, goto, wait.
 *   It also records the network requests/responses the page made and reads
 *   the cookies of the page's own origin. One fresh Chromium per call,
 *   always closed, including on error/timeout paths.
 *
 * Cycle 20 (elite report media): interactWithPage also accepts a capped
 * viewport, extra headers (actor session, never recorded), Playwright
 * recordVideo into a caller-owned directory, step hooks (the media
 * service screenshots key steps through them) and a finalCheck hook.
 * maskSensitiveFields() blurs password/OTP/card inputs in the DOM before
 * any screenshot/recording frame is taken. Video is finalised by closing
 * the context before the browser; a missing/failed video is reported
 * honestly (videoPath null), never fabricated.
 *
 * Scope is the one guardrail and it is enforced here, not just in the
 * tool layer: every navigation is checked BEFORE it runs, and every
 * request the page makes is gated by a route handler that aborts
 * out-of-scope requests before they leave the browser — so a click that
 * would navigate out of scope is refused, never followed. `checkScope`
 * defaults to the SSRF guard (`assertPublicHost`); the tool layer passes a
 * bound `assertInScope(userId, …)` (see the wiring snippet in the human
 * hunter log) so the agent's authorisation is checked on every hop, not
 * just on the first URL.
 *
 * Playwright is an OPTIONAL dependency: it is declared in package.json
 * but the 1 GB server cannot also carry a browser download in the api
 * image yet. Until it is installed — `npm i playwright-core` plus a
 * Chromium binary (the hunter-tools image ships one; point
 * BROWSER_EXECUTABLE_PATH at it), or `npx playwright install chromium`
 * on a bigger host — `isBrowserAvailable()` is false and both entry
 * points answer with the honest "not installed" note instead of failing.
 * Scope is checked before any launch, and the SSRF guard
 * (assertPublicHost) runs inside renderPage too, so a redirect to an
 * internal address is refused.
 */
import { config } from '../config/env.js';
import { assertPublicHost, hostOf } from './scope.js';

const LAUNCH_TIMEOUT_MS = 45000;
const ACTION_TIMEOUT_MS = 30000;
const MAX_NETWORK_ENTRIES = 200;
const MAX_BODY_BYTES = 65536;

let cachedAvailability = null;
/** Browsers currently open from this module — 0 means nothing leaked. */
let openBrowserCount = 0;
/**
 * Cycle 10 pool cap: at most ONE Chromium at a time on the 1 GB VM,
 * however many pool workers ask. Extra launches queue behind the slot
 * (same shape as the sandbox heavy slot) instead of piling up RAM.
 */
export const BROWSER_MAX_CONCURRENT = 1;
let browserTail = Promise.resolve();
let browserRunning = 0;
let browserWaiting = 0;
const slotReleases = new WeakMap();

export function browserSlotStatus() {
  return { running: browserRunning, waiting: browserWaiting, maxConcurrent: BROWSER_MAX_CONCURRENT, open: openBrowserCount };
}

async function acquireBrowserSlot() {
  browserWaiting += 1;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const before = browserTail;
  browserTail = before.then(() => held);
  await before.catch(() => {});
  browserWaiting -= 1;
  browserRunning += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    browserRunning = Math.max(0, browserRunning - 1);
    release();
  };
}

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

/** How many browsers launched from this module are still open (leak check). */
export function getOpenBrowserCount() {
  return openBrowserCount;
}

/** Launch options shared by every render: no sandbox (rootless containers), no /dev/shm. */
export function chromiumLaunchOptions() {
  return {
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-software-rasterizer'],
    ...(config.BROWSER_EXECUTABLE_PATH ? { executablePath: config.BROWSER_EXECUTABLE_PATH } : {}),
  };
}

/**
 * Launches one Chromium, with the launch-timeout leak fix: if the launch
 * loses the race to the timeout, the browser that resolves later is still
 * closed. Returns { browser } or { browser: null, notInstalled: true }.
 * Callers MUST pass the browser to closeBrowser(), in a finally.
 */
async function launchChromium() {
  const found = await loadPlaywright();
  if (!found) return { browser: null, notInstalled: true };
  const releaseSlot = await acquireBrowserSlot();
  const { chromium } = found;
  const launched = chromium.launch(chromiumLaunchOptions());
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Browser launch timed out')), LAUNCH_TIMEOUT_MS);
  });
  let browser;
  try {
    browser = await Promise.race([launched, timeout]);
  } catch (err) {
    // The launch may still resolve later with a live browser — close it
    // then, or the Chromium leaks. (Only attached on the failure path:
    // attaching it up front would close a launch that wins the race.)
    launched.then((b) => b.close().catch(() => {})).catch(() => {});
    releaseSlot();
    throw err;
  } finally {
    // A won race must not leave its 45 s timer behind: it would hold the
    // process (and a test run) open for the full timeout after every call.
    clearTimeout(timer);
  }
  openBrowserCount += 1;
  slotReleases.set(browser, releaseSlot);
  return { browser };
}

/** Closes a browser launched by launchChromium() and drops the open count. */
async function closeBrowser(browser) {
  if (!browser) return;
  try {
    await browser.close();
  } catch {
    // already closed / crashed — nothing to do
  } finally {
    openBrowserCount = Math.max(0, openBrowserCount - 1);
    slotReleases.get(browser)?.();
    slotReleases.delete(browser);
  }
}

/**
 * Renders one in-scope URL in a fresh headless Chromium and returns its
 * title + visible text. The browser is always closed, even on timeout.
 * Returns { ok, url, title, text } or { ok:false, error|note }.
 */
export async function renderPage({ url, waitMs = 2000, checkScope = null } = {}) {
  const target = String(url ?? '');
  let browser = null;
  try {
    await assertPublicHost(hostOf(target), { allowPrivate: false }); // browser cannot pin DNS: SSRF guard stays strict even in tests
    if (typeof checkScope === 'function') await checkScope(target, 'GET');
    const launched = await launchChromium();
    if (launched.notInstalled) return { ok: false, note: 'The headless browser is not installed on this server. Use http_fetch instead.' };
    browser = launched.browser;
    const context = await browser.newContext({ userAgent: 'B0SS-Hunter/1.0 (authorised security research)' });
    // Redirect gate (architecture upgrade): a navigation (incl. every
    // redirect hop) is scope-checked before it leaves the browser, so a
    // 302 cannot walk the render out of scope. Subresources (the page's own
    // assets) are not testing targets and still load.
    const refusedNav = [];
    await context.route('**/*', async (route) => {
      const req = route.request();
      if (/^(data|blob|about):/i.test(req.url())) return route.continue().catch(() => {});
      try {
        // Every request is SSRF-checked (a page must not make the browser
        // hit metadata/internal addresses via subresources); navigation
        // and data requests are additionally scope+method checked.
        // Static subresources (CDN scripts/fonts/images) still load.
        await assertPublicHost(hostOf(req.url()), { allowPrivate: false });
        const dataRequest = req.isNavigationRequest()
          || ['document', 'xhr', 'fetch', 'websocket', 'eventsource'].includes(req.resourceType());
        if (dataRequest && typeof checkScope === 'function') {
          await checkScope(req.url(), req.method());
        }
        await route.continue();
      } catch (err) {
        refusedNav.push({ url: req.url(), error: String(err.message ?? err).slice(0, 200) });
        await route.abort().catch(() => {});
      }
    });
    const page = await context.newPage();
    const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((err) => {
      if (refusedNav.length) throw new Error(`Refused: navigation to ${refusedNav[0].url} is out of scope (${refusedNav[0].error})`);
      throw err;
    });
    if (refusedNav.length) throw new Error(`Refused: navigation to ${refusedNav[0].url} is out of scope (${refusedNav[0].error})`);
    if (typeof checkScope === 'function') await checkScope(page.url(), 'GET');
    await page.waitForTimeout(Math.min(Number(waitMs) || 0, 10000));
    const text = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, 20000);
    return { ok: true, url: page.url(), status: response?.status() ?? null, title: await page.title(), text };
  } catch (err) {
    return { ok: false, error: String(err.message ?? err).slice(0, 500) };
  } finally {
    await closeBrowser(browser);
  }
}

// ---------------------------------------------------------------------------
// Multi-step interaction
// ---------------------------------------------------------------------------

/** Step actions interactWithPage() understands. */
export const BROWSER_ACTIONS = ['click', 'fill', 'type', 'press', 'goto', 'wait', 'waitForSelector'];

/** Default scope check when the caller passes none: SSRF guard only. */
async function defaultCheckScope(url) {
  await assertPublicHost(hostOf(url), { allowPrivate: false });
}

/** True when a cookie belongs to the page's host (its own origin only). */
function cookieIsForHost(cookie, host) {
  const domain = String(cookie.domain ?? '').replace(/^\./, '').toLowerCase();
  return Boolean(host) && (domain === host || host.endsWith(`.${domain}`));
}

export const BROWSER_VIEWPORT_CAPS = Object.freeze({ width: 1280, height: 720 });

/** Clamp a requested viewport to the 1 GB-safe recording cap. */
export function clampViewport(viewport) {
  if (!viewport || typeof viewport !== 'object') return null;
  const width = Math.max(320, Math.min(Number(viewport.width) || BROWSER_VIEWPORT_CAPS.width, BROWSER_VIEWPORT_CAPS.width));
  const height = Math.max(240, Math.min(Number(viewport.height) || BROWSER_VIEWPORT_CAPS.height, BROWSER_VIEWPORT_CAPS.height));
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * Blur/mask sensitive inputs in the live DOM before a screenshot or a
 * recording frame: password fields, OTP/one-time-code, card fields and
 * anything the page itself marked sensitive. Visual only — values are
 * never read back. Re-apply after every navigation (new DOM). Returns
 * how many fields were masked; never throws into the session.
 */
export async function maskSensitiveFields(page) {
  try {
    return await page.evaluate(() => {
      const sel = [
        'input[type="password"]',
        'input[autocomplete="one-time-code"]', 'input[autocomplete^="cc-"]',
        'input[name*="otp" i]', 'input[name*="password" i]', 'input[name*="passwd" i]',
        'input[name*="card" i]', 'input[name*="cvv" i]', 'input[name*="cvc" i]',
        'input[name*="secret" i]', 'input[name*="token" i]',
        '[data-sensitive]', '[data-secret]',
      ].join(',');
      let n = 0;
      for (const el of document.querySelectorAll(sel)) {
        el.style.setProperty('filter', 'blur(6px)', 'important');
        el.style.setProperty('-webkit-text-security', 'disc', 'important');
        el.setAttribute('data-b0ss-masked', '1');
        n += 1;
      }
      return n;
    });
  } catch {
    return 0;
  }
}

/**
 * Runs a multi-step interaction in a fresh headless Chromium and returns
 * the rendered page plus what happened along the way.
 *
 * @param {string} url — starting URL (scope-checked before any launch).
 * @param {Array} steps — in order, each { action, selector?, value?, key?,
 *   url?, ms?, timeoutMs? }:
 *   - { action:'click', selector } — click; a navigation it triggers is
 *     scope-checked (see below) and refused, not followed, if out of scope.
 *   - { action:'fill', selector, value } — set an input's value.
 *   - { action:'type', selector, value } — type into an input.
 *   - { action:'press', selector, key } — press a key (e.g. 'Enter').
 *   - { action:'goto', url } — navigate (scope-checked before it runs).
 *   - { action:'wait', ms } — pause (capped at 10 s).
 *   - { action:'waitForSelector', selector } — wait for an element.
 *   Any step may set timeoutMs (ms, capped at 30 s) for its own action.
 *   Filled/typed values are NEVER recorded in the result or in errors.
 * @param {Function} checkScope — async (url) => throws when the URL is not
 *   allowed. Defaults to the SSRF guard; the tool layer passes a bound
 *   assertInScope(userId, …) so authorisation is enforced on every hop.
 * @param {boolean} captureNetwork — record request URL/method/status
 *   (default true; no bodies unless includeBodies).
 * @param {boolean} captureCookies — read the page's own cookies (default
 *   true; other origins' cookies are never returned).
 * @param {boolean} includeBodies — also capture response bodies, only for
 *   document/xhr/fetch responses, size-capped by maxBodyBytes.
 * @param {number} timeoutMs — hard session deadline (default 60000).
 *
 * Returns { ok, url, status, title, text, network, cookies, steps } or
 * { ok:false, error, url?, network, cookies, steps } on any failure. The
 * browser is always closed, including on error/timeout paths.
 */
export async function interactWithPage({
  url,
  steps = [],
  checkScope = null,
  waitMs = 2000,
  captureNetwork = true,
  captureCookies = true,
  includeBodies = false,
  maxBodyBytes = 4096,
  timeoutMs = 60000,
  viewport = null,
  extraHTTPHeaders = null,
  recordVideoDir = null,
  hooks = null,
  finalCheck = null,
} = {}) {
  const target = String(url ?? '');
  const check = typeof checkScope === 'function' ? checkScope : defaultCheckScope;
  const deadline = Date.now() + (Number(timeoutMs) || 60000);
  const bodyCap = Math.max(0, Math.min(Number(maxBodyBytes) || 0, MAX_BODY_BYTES));
  const stepResults = [];
  const network = [];
  const refused = [];
  let browser = null;
  let page = null;
  let context = null;
  let lastStatus = null;
  let videoPath = null;
  let videoError = null;
  const hookErrors = [];
  const runHook = async (name, arg) => {
    const fn = hooks?.[name];
    if (typeof fn !== 'function' || !page) return;
    try { await fn(page, arg); } catch (err) {
      // A capture hook must never break the reproduction itself; the
      // failure is recorded so media provenance stays honest.
      hookErrors.push({ hook: name, error: String(err?.message ?? err).slice(0, 200) });
    }
  };

  const remainingMs = () => deadline - Date.now();
  const actionTimeout = () => Math.max(1, Math.min(remainingMs(), ACTION_TIMEOUT_MS));

  try {
    // Scope before any launch, and before the first navigation.
    await check(target, 'GET');
    const launched = await launchChromium();
    if (launched.notInstalled) return { ok: false, note: 'The headless browser is not installed on this server, so browser interaction is unavailable.' };
    browser = launched.browser;

    const vp = clampViewport(viewport);
    context = await browser.newContext({
      userAgent: 'B0SS-Hunter/1.0 (authorised security research)',
      ...(vp ? { viewport: vp } : {}),
      ...(extraHTTPHeaders && typeof extraHTTPHeaders === 'object' ? { extraHTTPHeaders } : {}),
      // True screen recording (Playwright/Chromium screencast -> webm).
      // Size is capped at the viewport cap; the file lands in the
      // caller-owned directory and is finalised on context close.
      ...(recordVideoDir ? { recordVideo: { dir: String(recordVideoDir), size: vp ?? { ...BROWSER_VIEWPORT_CAPS } } } : {}),
    });
    page = await context.newPage();

    // Network log: URL + method + status only, no bodies by default.
    const byRequest = new Map();
    if (captureNetwork) {
      page.on('request', (req) => {
        if (network.length >= MAX_NETWORK_ENTRIES) return;
        const entry = { url: req.url(), method: req.method(), status: null, resourceType: req.resourceType() };
        byRequest.set(req, entry);
        network.push(entry);
      });
      page.on('response', async (res) => {
        const entry = byRequest.get(res.request());
        if (!entry) return;
        entry.status = res.status();
        if (res.request().isNavigationRequest()) lastStatus = res.status();
        if (includeBodies && ['document', 'xhr', 'fetch'].includes(res.request().resourceType())) {
          try {
            const buf = await res.body();
            entry.body = buf.subarray(0, bodyCap).toString('utf8');
          } catch {
            // Body unreadable (redirect, cached, already consumed) — leave it absent.
          }
        }
      });
    }

    // Scope gate on EVERY request: an out-of-scope request is aborted
    // before it leaves the browser, so a click can never follow the
    // browser out of scope. Refusals are recorded for the caller.
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (/^(data|blob|about):/i.test(reqUrl)) return route.continue().catch(() => {});
      try {
        await check(reqUrl, route.request().method());
        await route.continue();
      } catch (err) {
        refused.push({ url: reqUrl, error: String(err.message ?? err).slice(0, 200) });
        await route.abort().catch(() => {});
      }
    });

    const throwIfRefused = () => {
      if (refused.length) {
        throw new Error(`Refused: request to ${refused[0].url} is out of scope (${refused[0].error})`);
      }
    };
    const throwIfTimedOut = () => {
      if (Date.now() > deadline) throw new Error('Browser session timed out');
    };

    const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: actionTimeout() });
    lastStatus = response?.status() ?? lastStatus;
    throwIfRefused();
    await runHook('onStart', { url: page.url(), status: lastStatus });

    let stepIndex = -1;
    for (const step of Array.isArray(steps) ? steps : []) {
      stepIndex += 1;
      throwIfTimedOut();
      throwIfRefused();
      const action = step?.action;
      if (!BROWSER_ACTIONS.includes(action)) {
        throw new Error(`Unknown browser action: ${String(action ?? '')}`.slice(0, 200));
      }
      const timeout = Number(step.timeoutMs)
        ? Math.max(1, Math.min(Number(step.timeoutMs), ACTION_TIMEOUT_MS, remainingMs()))
        : actionTimeout();
      if (action === 'wait') {
        await page.waitForTimeout(Math.min(Number(step.ms) || 0, 10000));
        stepResults.push({ action, ok: true, url: page.url() });
        continue;
      }
      if (action === 'goto') {
        const dest = String(step.url ?? '');
        await check(dest, 'GET');
        const res = await page.goto(dest, { waitUntil: 'domcontentloaded', timeout });
        lastStatus = res?.status() ?? lastStatus;
        stepResults.push({ action, ok: true, url: page.url() });
        continue;
      }
      const selector = String(step.selector ?? '');
      if (!selector) throw new Error(`Browser step "${action}" needs a selector`);
      if (action === 'click') {
        await page.click(selector, { timeout });
        // Let a navigation the click triggered settle. If the click tried
        // to leave scope, the route handler refused it (the browser lands
        // on its error page instead) — report the refused URL, not the
        // error page. Otherwise verify the browser is still in scope
        // (routing already refused any out-of-scope request, so this is
        // defence in depth).
        await page.waitForTimeout(300);
        throwIfRefused();
        await check(page.url(), 'GET');
        stepResults.push({ action, selector, ok: true, url: page.url() });
      } else if (action === 'fill') {
        if (typeof step.value !== 'string') throw new Error('Browser step "fill" needs a string value');
        await page.fill(selector, step.value, { timeout });
        stepResults.push({ action, selector, ok: true, url: page.url() });
      } else if (action === 'type') {
        if (typeof step.value !== 'string') throw new Error('Browser step "type" needs a string value');
        await page.type(selector, step.value, { timeout });
        stepResults.push({ action, selector, ok: true, url: page.url() });
      } else if (action === 'press') {
        if (typeof step.key !== 'string' || !step.key) throw new Error('Browser step "press" needs a key');
        await page.press(selector, step.key, { timeout });
        await page.waitForTimeout(300);
        throwIfRefused();
        await check(page.url(), 'GET');
        stepResults.push({ action, selector, ok: true, url: page.url() });
      } else if (action === 'waitForSelector') {
        await page.waitForSelector(selector, { timeout });
        stepResults.push({ action, selector, ok: true, url: page.url() });
      }
      throwIfRefused();
      await runHook('afterStep', { step, index: stepIndex, url: page.url() });
    }

    // The final URL is re-checked: a same-document or scripted move must
    // not have carried the browser somewhere the scope does not allow.
    await check(page.url(), 'GET');
    throwIfRefused();
    await page.waitForTimeout(Math.min(Number(waitMs) || 0, 10000));

    const host = hostOf(page.url());
    let cookies = [];
    if (captureCookies) {
      const all = await context.cookies().catch(() => []);
      cookies = all
        .filter((c) => cookieIsForHost(c, host))
        .map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite }));
    }
    const text = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, 20000);
    let finalCheckResult = null;
    if (typeof finalCheck === 'function') {
      try { finalCheckResult = await finalCheck(page, { url: page.url(), status: lastStatus, text }); }
      catch (err) { finalCheckResult = { ok: false, error: String(err?.message ?? err).slice(0, 200) }; }
    }
    await runHook('onEnd', { url: page.url(), status: lastStatus });
    // Finalise the recording BEFORE returning: Playwright writes the
    // webm on context close. Failure leaves videoPath null (honest).
    if (recordVideoDir && page) {
      const video = page.video?.();
      await context?.close().catch(() => {});
      context = null;
      if (video) {
        videoPath = await video.path().catch((err) => { videoError = String(err?.message ?? err).slice(0, 200); return null; });
      } else videoError = 'browser produced no video handle';
    }
    return {
      ok: true,
      url: page.url(),
      status: lastStatus,
      title: await page.title().catch(() => ''),
      text,
      network,
      cookies,
      steps: stepResults,
      ...(recordVideoDir ? { videoPath, ...(videoError ? { videoError } : {}) } : {}),
      ...(hookErrors.length ? { hookErrors } : {}),
      ...(finalCheckResult != null ? { finalCheck: finalCheckResult } : {}),
    };
  } catch (err) {
    // Best-effort partial results: what the session saw before it failed.
    let cookies = [];
    if (page && captureCookies) {
      try {
        const host = hostOf(page.url());
        const all = await page.context().cookies().catch(() => []);
        cookies = all.filter((c) => cookieIsForHost(c, host));
      } catch {
        cookies = [];
      }
    }
    // Partial recording on crash/timeout: finalise what exists so the
    // manifest can label it partial instead of losing it silently.
    if (recordVideoDir && page && context) {
      const video = page.video?.();
      await context.close().catch(() => {});
      context = null;
      if (video) videoPath = await video.path().catch(() => null);
    }
    return {
      ok: false,
      error: String(err.message ?? err).slice(0, 500),
      url: page ? page.url() : target,
      network,
      cookies,
      steps: stepResults,
      ...(recordVideoDir ? { videoPath, partial: Boolean(videoPath) } : {}),
      ...(hookErrors.length ? { hookErrors } : {}),
    };
  } finally {
    await closeBrowser(browser);
  }
}
