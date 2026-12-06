/**
 * Browser multi-step interaction (gap 5): click, fill/type, press, network
 * log, cookies, out-of-scope refusal, no leaked browser.
 *
 * Mock LLM only — no LLM is involved at all; everything runs against local
 * HTTP servers on TEST_PORT_BASE (default 25434) and TEST_PORT_BASE+1.
 * Where Playwright/Chromium is unavailable the browser tests skip cleanly
 * instead of failing the suite; the scope/SSRF tests still run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

import { config } from '../src/config/env.js';
import {
  interactWithPage,
  renderPage,
  isBrowserAvailable,
  getOpenBrowserCount,
} from '../src/services/browser.js';

const PORT = Number(process.env.TEST_PORT_BASE || 25434);
const OUT_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT_BASE = `http://127.0.0.1:${OUT_PORT}`;

// A Chromium binary for the test run, when one is present on this machine:
// BROWSER_EXECUTABLE_PATH from the environment first, then the Playwright
// browser cache. When none exists the browser tests skip (see probe).
const HEADLESS_SHELL = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const binaryCandidate = [process.env.BROWSER_EXECUTABLE_PATH, HEADLESS_SHELL].find(
  (p) => p && fs.existsSync(p),
);

/** Scope check for the tests: only the in-scope mock server is allowed. */
const checkScope = async (u) => {
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error(`out of scope: ${u}`);
  }
  if (parsed.origin === BASE) return;
  throw new Error(`out of scope: ${u}`);
};

const HOME_PAGE = `
<html><head><meta charset="utf-8"><title>Mock Target</title></head><body>
<h1>Mock Target</h1>
<a id="to-step2" href="/step2">step two</a>
<a id="to-outside" href="${OUT_BASE}/">outside</a>
<form id="login-form" action="/login" method="post">
  <input id="user" name="user">
  <input id="pass" name="pass" type="password">
  <button id="login-btn" type="submit">Log in</button>
</form>
<button id="fetch-btn">ping</button>
<script>
  document.getElementById('fetch-btn').addEventListener('click', () => {
    fetch('/api/ping').then((r) => r.json()).then((d) => {
      const s = document.createElement('span');
      s.id = 'ping-result';
      s.textContent = d.pong ? 'pong!' : 'no';
      document.body.appendChild(s);
    });
  });
</script>
</body></html>`;

let web;
let outside;
let outsideRequests = 0;

let browserReady = false;
let playrightAvailable = false;

test('setup: local mock servers (in-scope + out-of-scope)', async () => {
  if (binaryCandidate) config.BROWSER_EXECUTABLE_PATH = binaryCandidate;
  web = http.createServer((req, res) => {
    if (req.url === '/step2') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><head><title>Step Two</title></head><body>Step two page</body></html>');
    }
    if (req.url === '/login' && req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        res.writeHead(302, {
          'set-cookie': 'session=mock-session-123; Path=/; HttpOnly',
          location: '/dashboard',
        });
        res.end();
      });
      return;
    }
    if (req.url === '/dashboard') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><head><meta charset="utf-8"><title>Dashboard</title></head><body>Dashboard — logged in</body></html>');
    }
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ pong: true }));
    }
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(HOME_PAGE);
  });
  outside = http.createServer((req, res) => {
    outsideRequests += 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>outside</body></html>');
  });
  await new Promise((r) => web.listen(PORT, '127.0.0.1', r));
  await new Promise((r) => outside.listen(OUT_PORT, '127.0.0.1', r));
});

test('probe: is a real browser available here?', async (t) => {
  const avail = await isBrowserAvailable();
  playrightAvailable = avail.available;
  if (!avail.available) {
    t.skip('Playwright is not installed here — browser tests skip, degradation is tested instead');
    return;
  }
  // A zero-step session is also the render-path check: title + text + network.
  const res = await interactWithPage({ url: `${BASE}/`, checkScope, waitMs: 500 });
  if (!res.ok && /executable|doesn't exist|ENOENT/i.test(`${res.error ?? ''} ${res.note ?? ''}`)) {
    t.skip(`Playwright is installed but no Chromium binary is available: ${res.error ?? res.note}`);
    return;
  }
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.title, 'Mock Target');
  assert.match(res.text, /Mock Target/);
  const homeHit = res.network.find((n) => n.url === `${BASE}/`);
  assert.ok(homeHit, 'network log captures the initial navigation');
  assert.equal(homeHit.method, 'GET');
  assert.equal(homeHit.status, 200);
  browserReady = true;
});

test('renderPage: localhost is still refused by the SSRF guard (no browser needed)', async () => {
  const res = await renderPage({ url: `${BASE}/` });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /internal/i);
});

test('interactWithPage: out-of-scope start URL is refused before any launch', async () => {
  assert.equal(getOpenBrowserCount(), 0);
  const res = await interactWithPage({ url: `${OUT_BASE}/`, checkScope });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /out of scope/i);
  assert.equal(getOpenBrowserCount(), 0, 'refused before launch: no browser opened');
});

test('interactWithPage: honest degradation when Playwright is missing', async (t) => {
  if (playrightAvailable) {
    t.skip('Playwright is installed here, so the degradation path cannot be exercised in this run');
    return;
  }
  const res = await interactWithPage({ url: `${BASE}/`, checkScope });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.note ?? '', /not installed/i);
});

// t.skip() marks a test skipped but does NOT stop it — callers must return.
const needsBrowser = (t) => {
  if (browserReady) return true;
  t.skip('no usable browser in this environment');
  return false;
};

test('click navigates in-scope and the render path still works', async (t) => {
  if (!needsBrowser(t)) return;
  assert.equal(getOpenBrowserCount(), 0);
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [{ action: 'click', selector: '#to-step2' }],
    checkScope,
    waitMs: 500,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.url, `${BASE}/step2`);
  assert.equal(res.title, 'Step Two');
  assert.match(res.text, /Step two page/);
  assert.equal(res.steps.length, 1);
  assert.equal(res.steps[0].action, 'click');
  assert.equal(res.steps[0].ok, true);
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the call');
});

test('fill + submit sets the cookie and the cookie read returns it (values never logged)', async (t) => {
  if (!needsBrowser(t)) return;
  assert.equal(getOpenBrowserCount(), 0);
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [
      { action: 'fill', selector: '#user', value: 'alice' },
      { action: 'fill', selector: '#pass', value: 's3cret-value' },
      { action: 'click', selector: '#login-btn' },
    ],
    checkScope,
    waitMs: 500,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.url, `${BASE}/dashboard`);
  assert.match(res.text, /Dashboard — logged in/);
  const session = res.cookies.find((c) => c.name === 'session');
  assert.ok(session, `session cookie returned: ${JSON.stringify(res.cookies)}`);
  assert.equal(session.value, 'mock-session-123');
  // The filled secret must not appear anywhere in the returned result.
  assert.equal(JSON.stringify(res).includes('s3cret-value'), false, 'filled value leaked into the result');
  assert.equal(JSON.stringify(res.steps).includes('s3cret-value'), false, 'filled value leaked into step results');
  const loginPost = res.network.find((n) => n.url === `${BASE}/login`);
  assert.ok(loginPost, 'network log captures the form POST');
  assert.equal(loginPost.method, 'POST');
  assert.equal(loginPost.status, 302);
  const dashboardGet = res.network.find((n) => n.url === `${BASE}/dashboard`);
  assert.ok(dashboardGet, 'network log captures the redirect target');
  assert.equal(dashboardGet.status, 200);
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the call');
});

test('network log captures the XHR request, and bodies only when requested', async (t) => {
  if (!needsBrowser(t)) return;
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [
      { action: 'press', selector: '#fetch-btn', key: 'Enter' },
      { action: 'waitForSelector', selector: '#ping-result' },
    ],
    checkScope,
    includeBodies: true,
    waitMs: 500,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.text, /pong!/);
  const ping = res.network.find((n) => n.url === `${BASE}/api/ping`);
  assert.ok(ping, 'network log captures the fetch() call');
  assert.equal(ping.method, 'GET');
  assert.equal(ping.status, 200);
  assert.ok(ping.body?.includes('"pong":true'), `body captured when requested: ${JSON.stringify(ping)}`);
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the call');
});

test('network log has no bodies by default', async (t) => {
  if (!needsBrowser(t)) return;
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [
      { action: 'press', selector: '#fetch-btn', key: 'Enter' },
      { action: 'waitForSelector', selector: '#ping-result' },
    ],
    checkScope,
    waitMs: 500,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const ping = res.network.find((n) => n.url === `${BASE}/api/ping`);
  assert.ok(ping, 'network log captures the fetch() call');
  assert.equal(ping.body, undefined, 'no body captured unless includeBodies is set');
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the call');
});

test('out-of-scope navigation from a click is refused and never requested', async (t) => {
  if (!needsBrowser(t)) return;
  const before = outsideRequests;
  assert.equal(getOpenBrowserCount(), 0);
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [{ action: 'click', selector: '#to-outside' }],
    checkScope,
    waitMs: 500,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /out of scope/i);
  assert.match(res.error, new RegExp(OUT_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the refused URL is named');
  assert.ok(!res.url.startsWith(OUT_BASE), `browser never followed out of scope (ended on ${res.url})`);
  assert.equal(outsideRequests, before, 'the out-of-scope server was never hit');
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the refused call');
});

test('a failing step returns ok:false and still closes the browser', async (t) => {
  if (!needsBrowser(t)) return;
  assert.equal(getOpenBrowserCount(), 0);
  const res = await interactWithPage({
    url: `${BASE}/`,
    steps: [{ action: 'click', selector: '#does-not-exist', timeoutMs: 2000 }],
    checkScope,
    waitMs: 500,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /#does-not-exist/i);
  assert.equal(getOpenBrowserCount(), 0, 'browser closed after the failed call');
});

test.after(async () => {
  // Destroy keep-alive sockets first: close() alone waits for them and
  // would hold the test process open for tens of seconds.
  web?.closeAllConnections?.();
  outside?.closeAllConnections?.();
  await new Promise((r) => (web ? web.close(r) : r()));
  await new Promise((r) => (outside ? outside.close(r) : r()));
});
