/**
 * Light recon tools (fit the 1 GB server): web_search keyless fallback,
 * port_scan, http_probe, dns_lookup, subdomain_enum, tls_check.
 * Local mock targets only (127.0.0.1 is allowed in tests); no internet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { setup } from './helpers/setup.js';

const t = await setup({ startWorker: false });
const { buildTools, runTool } = await import('../src/services/tools.js');
const { addOwnedAsset } = await import('../src/services/scope.js');
const { parseDuckDuckGo, parseBing } = await import('../src/services/recon.js');
const { config } = await import('../src/config/env.js');
const { request, auth, signup } = t;

let alice;
let chatId;
let web;
let webPort;
let closedPort;

const call = (name, args = {}) => {
  const ctx = { userId: alice.user.id, chatId, job: null };
  return runTool(ctx, buildTools(ctx), { id: 'tc1', name, arguments: JSON.stringify(args) });
};

const DDG_HTML = `
<div class="result results_links results_links_deep web-result ">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fowasp.org%2Fwww-project-top-ten%2F&amp;rut=abc">OWASP <b>Top Ten</b></a></h2>
  <a class="result__snippet" href="x">The OWASP Top 10 is a standard awareness document &amp; more.</a>
</div>
<div class="result results_links web-result ">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://portswigger.net/web-security">Web Security Academy</a></h2>
  <a class="result__snippet" href="y">Free online training.</a>
</div>`;

test('setup: user, hunt, owned asset 127.0.0.1, local web server', async () => {
  alice = await signup('Recon Alice');
  const chat = await request.post('/v1/chats').set(auth(alice.token)).send({ title: 'Recon' });
  chatId = chat.body.id;
  await addOwnedAsset(alice.user.id, { identifier: '127.0.0.1' });
  web = http.createServer((req, res) => {
    if (req.url.startsWith('/ddg')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(DDG_HTML);
    }
    res.writeHead(200, { 'content-type': 'text/html', server: 'MockServer/1.0', 'x-powered-by': 'Express', 'set-cookie': 'sid=1; Path=/' });
    res.end('<html><head><title>Mock Target</title></head><body>hi</body></html>');
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  webPort = web.address().port;
  // A port that is certainly closed: open a server, note its port, close it.
  const tmp = net.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  closedPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
});

test('parseDuckDuckGo: real URLs, titles and snippets; redirect links unwrapped', () => {
  const out = parseDuckDuckGo(DDG_HTML, 5);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://owasp.org/www-project-top-ten/');
  assert.equal(out[0].title, 'OWASP Top Ten');
  assert.match(out[0].snippet, /awareness document & more/);
  assert.equal(out[1].url, 'https://portswigger.net/web-security');
});

test('parseBing: results from Bing markup', () => {
  const html = '<ol><li class="b_algo" data-x="1"><h2><a href="https://owasp.org/Top10/" h="ID=1">OWASP <strong>Top 10</strong></a></h2><div><p class="b_lineclamp2">The standard &amp; list.</p></div></li></ol>';
  assert.deepEqual(parseBing(html, 5), [{ title: 'OWASP Top 10', url: 'https://owasp.org/Top10/', snippet: 'The standard & list.' }]);
});

test('web_search works without a search API (keyless fallback)', async () => {
  const saved = [config.WEB_SEARCH_URL, config.WEB_SEARCH_FALLBACK_URL, config.WEB_SEARCH_FALLBACK2_URL];
  config.WEB_SEARCH_URL = '';
  config.WEB_SEARCH_FALLBACK_URL = `http://127.0.0.1:${webPort}/ddg`;
  config.WEB_SEARCH_FALLBACK2_URL = `http://127.0.0.1:${webPort}/none`;
  try {
    const out = await call('web_search', { query: 'owasp top ten', count: 3 });
    assert.equal(out.ok, true);
    assert.equal(out.provider, 'duckduckgo');
    assert.equal(out.results.length, 2);
  } finally {
    [config.WEB_SEARCH_URL, config.WEB_SEARCH_FALLBACK_URL, config.WEB_SEARCH_FALLBACK2_URL] = saved;
  }
});

test('port_scan finds the open port and reports the closed one', async () => {
  const out = await call('port_scan', { host: '127.0.0.1', ports: [webPort, closedPort] });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.scanned, 2);
  assert.deepEqual(out.open.map((p) => p.port), [webPort]);
  assert.equal(out.closed, 1);
});

test('http_probe reads title, server headers, cookie flags and missing security headers', async () => {
  const out = await call('http_probe', { target: `http://127.0.0.1:${webPort}/` });
  assert.equal(out.ok, true, JSON.stringify(out));
  const r = out.results[0];
  assert.equal(r.status, 200);
  assert.equal(r.title, 'Mock Target');
  assert.equal(r.server, 'MockServer/1.0');
  assert.equal(r.poweredBy, 'Express');
  assert.ok(r.missingSecurityHeaders.includes('content-security-policy'));
  assert.equal(r.cookies[0].name, 'sid');
  assert.equal(r.cookies[0].httpOnly, false);
});

test('tls_check answers cleanly when the port has no TLS', async () => {
  const out = await call('tls_check', { host: '127.0.0.1', port: closedPort });
  assert.equal(out.ok, false);
  assert.ok(out.error);
});

test('scope guardrail: every recon tool refuses an out-of-scope target', async () => {
  for (const [name, args] of [
    ['port_scan', { host: 'not-mine.example' }],
    ['http_probe', { target: 'https://not-mine.example' }],
    ['dns_lookup', { host: 'not-mine.example' }],
    ['subdomain_enum', { domain: 'not-mine.example' }],
    ['tls_check', { host: 'not-mine.example' }],
  ]) {
    const out = await call(name, args);
    assert.equal(out.ok, false, name);
    assert.match(out.error, /not in scope/i, name);
  }
});

test('verify_ownership: gives a stable token, refuses until the token is found', async () => {
  const a = await call('verify_ownership', { domain: 'my-site-b0ss.invalid' });
  assert.equal(a.ok, true);
  assert.equal(a.verified, false);
  assert.match(a.token, /^b0ss-verify=[a-f0-9]{32}$/);
  const again = await call('verify_ownership', { domain: 'https://my-site-b0ss.invalid/x' });
  assert.equal(again.token, a.token);
  const inScope = await call('verify_ownership', { domain: '127.0.0.1' });
  assert.equal(inScope.alreadyInScope, true);
});

test('teardown', async () => {
  web.closeAllConnections?.();
  await new Promise((r) => web.close(r));
  await t.teardown();
});
