/**
 * Light recon tools that fit a 1 GB server.
 *
 * Big scanners (nmap, nuclei, subfinder) need a sandbox image and lots of RAM.
 * These are small, pure-Node stand-ins that cover the everyday recon steps:
 *
 *   webSearch      keyless web search (DuckDuckGo HTML) when no search API is configured
 *   dnsRecords     A / AAAA / CNAME / MX / NS / TXT for a host
 *   enumSubdomains certificate-transparency logs (crt.sh) + a small DNS wordlist
 *   portScan       TCP connect scan of common ports, few sockets at a time
 *   httpProbe      status, title, server, redirects and missing security headers
 *   tlsInfo        certificate subject/issuer/expiry, protocol and cipher
 *
 * Every function that touches a target expects the caller (the tool wrapper in
 * tools.js) to have checked scope first. Network-level SSRF protection lives here:
 * nothing ever connects to private/internal addresses.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { config } from '../config/env.js';
import crypto from 'node:crypto';
import { errors } from '../lib/errors.js';
import { assertPublicHost, resolvePublicAddresses, safeFetch, hostOf } from './scope.js';

const UA = 'B0SS-Hunter/1.0 (authorised security research)';

// DNS answers must never hang a hunt: short per-query timeouts.
const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
const withTimeout = (p, ms, fallback) => Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms).unref())]);
const lookupAll = (host) => withTimeout(dns.lookup(host, { all: true, verbatim: true }).catch(() => []), 5000, []);

/** Resolves a host to its public IPv4/IPv6 addresses (internal ones dropped). */
export async function publicAddresses(host) {
  // Resolve ONCE and validate every answer (any non-public refuses);
  // callers connect to these exact addresses — no second lookup to
  // rebind. Test flag allows local mock targets.
  const addresses = await resolvePublicAddresses(host, { allowPrivate: config.ALLOW_PRIVATE_NETWORK_TARGETS });
  return addresses.map((a) => a.address);
}

// ---------------------------------------------------------------------------
// Web search (keyless fallback)
// ---------------------------------------------------------------------------

function decodeEntities(s) {
  return String(s)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parses DuckDuckGo's HTML results page. Exported for tests. */
export function parseDuckDuckGo(html, count = 5) {
  const out = [];
  const blocks = String(html).split(/class="result(?:\s|")/).slice(1);
  for (const block of blocks) {
    const a = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    let url = a[1].replace(/&amp;/g, '&');
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    // A malformed escape in one redirect skips that result; it must
    // never throw and kill the whole parse.
    if (uddg) {
      try { url = decodeURIComponent(uddg[1]); } catch { continue; }
    }
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue; // skip ads
    const snip = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    out.push({ title: decodeEntities(a[2]), url, snippet: snip ? decodeEntities(snip[1]) : '' });
    if (out.length >= count) break;
  }
  return out;
}

/** Parses Bing's results page (second keyless fallback). Exported for tests. */
export function parseBing(html, count = 5) {
  const out = [];
  for (const block of String(html).split(/<li class="b_algo"/).slice(1)) {
    const a = block.match(/<h2[^>]*>\s*<a[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    out.push({ title: decodeEntities(a[2]), url: a[1].replace(/&amp;/g, '&'), snippet: p ? decodeEntities(p[1]) : '' });
    if (out.length >= count) break;
  }
  return out;
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

export async function webSearch(query, count = 5) {
  const q = String(query ?? '').trim().slice(0, 300);
  if (!q) throw errors.validation('query is required', { field: 'query' });
  const n = Math.min(10, Math.max(1, Number(count) || 5));
  const providers = [
    ['duckduckgo', config.WEB_SEARCH_FALLBACK_URL || 'https://html.duckduckgo.com/html/', parseDuckDuckGo],
    ['bing', config.WEB_SEARCH_FALLBACK2_URL || 'https://www.bing.com/search', parseBing],
  ];
  const notes = [];
  for (const [name, base, parse] of providers) {
    try {
      const url = new URL(base);
      url.searchParams.set('q', q);
      const res = await safeFetch(url.toString(), { headers: BROWSER_HEADERS, timeoutMs: 15000 });
      if (res.status !== 200) { notes.push(`${name} answered ${res.status}`); continue; }
      const results = parse(res.text(), n);
      if (results.length) return { ok: true, provider: name, results };
      notes.push(`${name} gave no results`);
    } catch (err) {
      notes.push(`${name}: ${String(err.message ?? err).slice(0, 80)}`);
    }
  }
  return { ok: false, results: [], note: `Web search is unavailable right now (${notes.join('; ')}). Fetch a known URL instead.` };
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

export async function dnsRecords(host) {
  const types = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT'];
  const records = {};
  for (const t of types) {
    try {
      const r = await resolver.resolve(host, t);
      records[t] = t === 'TXT' ? r.map((x) => x.join('')).slice(0, 20) : t === 'MX' ? r.map((x) => `${x.priority} ${x.exchange}`) : r;
    } catch {
      /* no record of this type */
    }
  }
  return { ok: true, host, records };
}

// ---------------------------------------------------------------------------
// Subdomains
// ---------------------------------------------------------------------------

export const SUBDOMAIN_WORDS = [
  'www', 'api', 'app', 'dev', 'staging', 'stage', 'test', 'qa', 'uat', 'beta', 'admin', 'portal', 'dashboard', 'mail', 'smtp',
  'vpn', 'remote', 'git', 'gitlab', 'jenkins', 'ci', 'jira', 'confluence', 'wiki', 'docs', 'help', 'support', 'status', 'blog',
  'shop', 'store', 'pay', 'payments', 'billing', 'auth', 'login', 'sso', 'id', 'accounts', 'account', 'm', 'mobile', 'static',
  'cdn', 'assets', 'img', 'images', 'media', 'files', 'upload', 'uploads', 's3', 'backup', 'db', 'grafana', 'kibana', 'prometheus',
  'internal', 'intranet', 'old', 'legacy', 'new', 'v1', 'v2', 'api-dev', 'api-staging', 'sandbox', 'demo', 'partners', 'developer',
  'developers', 'graphql', 'ws', 'socket', 'chat', 'crm', 'erp', 'hr', 'careers', 'jobs', 'events', 'forum', 'community', 'news',
];

async function resolves(name) {
  try {
    const r = await lookupAll(name);
    return r.length ? r.map((x) => x.address) : null;
  } catch {
    return null;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight (keeps RAM and sockets low). */
async function pool(items, limit, fn) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function enumSubdomains(domain, { useCrtSh = true, wordlist = true, max = 200 } = {}) {
  const root = String(domain).toLowerCase().replace(/^\*\./, '');
  const found = new Map();
  const notes = [];
  if (useCrtSh) {
    try {
      const res = await safeFetch(`https://crt.sh/?q=${encodeURIComponent(`%.${root}`)}&output=json`, { headers: { 'User-Agent': UA }, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 });
      if (res.status < 400) {
        const rows = JSON.parse(res.text() || '[]');
        for (const row of rows) {
          for (const n of String(row.name_value ?? '').split('\n')) {
            const name = n.trim().toLowerCase().replace(/^\*\./, '');
            if (name && (name === root || name.endsWith(`.${root}`))) found.set(name, { name, source: 'crt.sh' });
          }
        }
      } else notes.push(`crt.sh answered ${res.status}`);
    } catch (err) {
      notes.push(`crt.sh unavailable: ${String(err.message ?? err).slice(0, 80)}`);
    }
  }
  if (wordlist) {
    const names = SUBDOMAIN_WORDS.map((w) => `${w}.${root}`).filter((n) => !found.has(n));
    const hits = await pool(names, 10, async (n) => ((await resolves(n)) ? n : null));
    for (const n of hits) if (n) found.set(n, { name: n, source: 'dns' });
  }
  const list = [...found.values()].slice(0, max);
  // Resolve the crt.sh names too (a few at a time) so dead names are marked.
  await pool(list, 10, async (s) => {
    const ips = await resolves(s.name);
    s.resolves = Boolean(ips);
    if (ips) s.ips = ips.slice(0, 4);
  });
  return { ok: true, domain: root, count: list.length, live: list.filter((s) => s.resolves).length, subdomains: list, ...(notes.length && { notes }), truncated: found.size > max };
}

// ---------------------------------------------------------------------------
// Port scan (TCP connect)
// ---------------------------------------------------------------------------

export const COMMON_PORTS = [
  21, 22, 23, 25, 53, 80, 81, 110, 111, 135, 139, 143, 389, 443, 445, 465, 587, 631, 636, 993, 995, 1080, 1433, 1521, 2049,
  2082, 2083, 2086, 2087, 2181, 2375, 2376, 3000, 3001, 3128, 3306, 3389, 4000, 4443, 4848, 5000, 5001, 5432, 5601, 5672, 5900,
  5984, 6379, 6443, 7001, 7070, 7443, 8000, 8008, 8080, 8081, 8088, 8089, 8090, 8161, 8443, 8500, 8834, 8888, 9000, 9001, 9042,
  9090, 9091, 9200, 9300, 9443, 10000, 11211, 15672, 27017, 50000,
];

const SERVICE = { 21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp', 53: 'dns', 80: 'http', 110: 'pop3', 143: 'imap', 389: 'ldap', 443: 'https', 445: 'smb', 465: 'smtps', 587: 'submission', 993: 'imaps', 995: 'pop3s', 1433: 'mssql', 1521: 'oracle', 2375: 'docker', 2376: 'docker-tls', 3000: 'http-dev', 3306: 'mysql', 3389: 'rdp', 5432: 'postgres', 5601: 'kibana', 5672: 'amqp', 5900: 'vnc', 5984: 'couchdb', 6379: 'redis', 6443: 'kubernetes', 8080: 'http-alt', 8443: 'https-alt', 9000: 'http-alt', 9200: 'elasticsearch', 11211: 'memcached', 15672: 'rabbitmq', 27017: 'mongodb' };

function probePort(ip, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let banner = '';
    let state = 'filtered';
    const done = () => {
      sock.destroy();
      resolve({ port, state, ...(banner && { banner: banner.slice(0, 120) }) });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      state = 'open';
      // Give chatty services (ssh, ftp, smtp, redis…) a moment to send a banner.
      setTimeout(done, 400);
    });
    sock.on('data', (d) => { banner += d.toString('latin1').replace(/[^\x20-\x7E]/g, '.'); });
    sock.once('timeout', done);
    sock.once('error', (err) => {
      if (err.code === 'ECONNREFUSED') state = 'closed';
      done();
    });
    sock.connect(port, ip);
  });
}

export async function portScan(host, { ports, timeoutMs = 1500, concurrency = 20 } = {}) {
  const ips = await publicAddresses(host);
  if (!ips.length) throw errors.notFound('That host could not be resolved to a public address');
  const ip = ips.find((x) => net.isIPv4(x)) ?? ips[0];
  const list = (Array.isArray(ports) && ports.length ? ports : COMMON_PORTS)
    .map(Number)
    .filter((p) => Number.isInteger(p) && p > 0 && p < 65536)
    .slice(0, 1000);
  const started = Date.now();
  const results = await pool([...new Set(list)], Math.min(50, Math.max(1, concurrency)), (p) => probePort(ip, p, Math.min(5000, Math.max(300, timeoutMs))));
  const open = results.filter((r) => r.state === 'open').map((r) => ({ ...r, service: SERVICE[r.port] ?? null }));
  return { ok: true, host, ip, scanned: results.length, open, closed: results.filter((r) => r.state === 'closed').length, filtered: results.filter((r) => r.state === 'filtered').length, ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// HTTP probe + security headers
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = ['strict-transport-security', 'content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'permissions-policy'];

export async function httpProbe(target, { assertScope = null } = {}) {
  const raw = String(target).trim();
  const urls = raw.includes('://') ? [raw] : [`https://${raw}`, `http://${raw}`];
  const out = [];
  for (const url of urls) {
    const started = Date.now();
    try {
      // Asset-exact: a bare-host probe tries https+http, but each scheme
      // is fetched only when the bound scope authorises that exact URL.
      if (assertScope) await assertScope(url, 'GET');
      const res = await safeFetch(url, { headers: { 'User-Agent': UA }, timeoutMs: 12000, maxBytes: 512 * 1024, returnRedirects: true });
      const body = res.text();
      const h = res.headers ?? {};
      const title = (body.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim();
      out.push({
        url,
        status: res.status,
        ms: Date.now() - started,
        title,
        server: h.server ?? null,
        poweredBy: h['x-powered-by'] ?? null,
        location: h.location ?? null,
        contentType: h['content-type'] ?? null,
        missingSecurityHeaders: SECURITY_HEADERS.filter((k) => !(k in h)),
        cookies: String(h['set-cookie'] ?? '').split(/,(?=\s*[^;=\s]+=)/).filter(Boolean).map((c) => ({
          name: c.split('=')[0].trim(),
          secure: /;\s*secure/i.test(c),
          httpOnly: /;\s*httponly/i.test(c),
          sameSite: c.match(/;\s*samesite=(\w+)/i)?.[1] ?? null,
        })).slice(0, 10),
      });
    } catch (err) {
      out.push({ url, error: String(err.message ?? err).slice(0, 160) });
    }
  }
  return { ok: out.some((r) => r.status), results: out };
}

// ---------------------------------------------------------------------------
// TLS
// ---------------------------------------------------------------------------

export async function tlsInfo(host, port = 443) {
  const ips = await publicAddresses(host);
  if (!ips.length) throw errors.notFound('That host could not be resolved to a public address');
  return new Promise((resolve) => {
    const sock = tls.connect({ host: ips[0], port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 10000 }, () => {
      const cert = sock.getPeerCertificate() ?? {};
      const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
      const result = {
        ok: true,
        host,
        port,
        protocol: sock.getProtocol(),
        cipher: sock.getCipher()?.name ?? null,
        authorized: sock.authorized,
        authorizationError: sock.authorizationError ? String(sock.authorizationError) : null,
        subject: cert.subject?.CN ?? null,
        issuer: cert.issuer?.O ?? cert.issuer?.CN ?? null,
        validFrom: cert.valid_from ?? null,
        validTo: cert.valid_to ?? null,
        daysLeft: validTo ? Math.round((validTo - Date.now()) / 86400000) : null,
        altNames: String(cert.subjectaltname ?? '').split(',').map((s) => s.trim().replace(/^DNS:/, '')).filter(Boolean).slice(0, 50),
      };
      sock.end();
      resolve(result);
    });
    sock.once('timeout', () => { sock.destroy(); resolve({ ok: false, host, port, error: 'TLS handshake timed out' }); });
    sock.once('error', (err) => { sock.destroy(); resolve({ ok: false, host, port, error: String(err.message).slice(0, 160) }); });
  });
}

// ---------------------------------------------------------------------------
// Self-directed recon-to-exploit chain (hunter-depth round, Bhavesh 2026-12-07)
//
// The agent decides for itself which of these to use and in which order —
// there is no fixed script. Each function only ever fetches what the caller
// (the tool wrapper in tools.js) already scope-checked: analyze_js fetches
// same-origin scripts of an in-scope page, discover_params probes the same
// host, wayback/github read PUBLIC third-party indexes about an in-scope
// target and return only in-scope results. Nothing here authenticates
// anywhere or touches a private address (safeFetch enforces that).
// ---------------------------------------------------------------------------

/** Generic secret shapes in JS/HTML (values are the target's own leaked strings, never the user's). */
const SECRET_PATTERNS = [
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'generic-sk-key', re: /\bsk-[A-Za-z0-9]{16,}\b/g },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { name: 'api-key-assignment', re: /api[_-]?key\s*[:=]\s*['"]([^'"]{8,})['"]/gi },
  { name: 'client-secret-assignment', re: /client[_-]?secret\s*[:=]\s*['"]([^'"]{8,})['"]/gi },
  { name: 'secret-assignment', re: /['"]?secret['"]?\s*[:=]\s*['"]([^'"]{8,})['"]/gi },
  { name: 'token-assignment', re: /['"]?token['"]?\s*[:=]\s*['"]([^'"]{16,})['"]/gi },
  { name: 'password-assignment', re: /password\s*[:=]\s*['"]([^'"]{4,})['"]/gi },
];

/** Paths that smell like hidden functionality. */
const HIDDEN_ROUTE_RE = /\/(admin|debug|internal|actuator|swagger|\.env|\.git|backup|config|private|test|staging|health|metrics)(?:[\/?#]|$)/gi;
/** Endpoint-like strings inside JS. */
const ENDPOINT_RE = /['"`](\/(?:api|v1|v2|v3|graphql|auth|admin|internal|debug|private|users|orders|account|billing|payments|search|upload|files)[^'"`\s]{0,120})['"`]/g;
const FETCH_CALL_RE = /(?:fetch|axios\.(?:get|post|put|patch|delete)|(?:\$\.ajax|XMLHttpRequest))\s*\(\s*['"`]([^'"`]{1,200})['"`]/g;
const COMMENT_HINT_RE = /(TODO|FIXME|HACK|XXX|api[_-]?key|secret|password|token|debug|admin|internal|http)/i;

/**
 * Line lookup over one text: newline offsets computed once, then a
 * binary search per match. The old slice+split per match was quadratic
 * on a match-dense bundle — a crafted 2 MB page (the analyzeJs cap)
 * took ~4.4 s in this function alone, times page + scripts + inline.
 */
function lineIndex(text) {
  const offsets = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) offsets.push(i);
  return (index) => {
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

function dedupe(items, key = (x) => `${x.value}`) {
  const seen = new Set();
  return items.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Pure extraction over one JS/HTML text: endpoints, secret shapes, source
 * maps, hidden routes, and comment hints. Exported for tests. `where` is a
 * line number (or the label the caller passes for inline scripts).
 */
export function extractJsArtefacts(text, { where = 'script' } = {}) {
  const src = String(text ?? '');
  const lineNo = lineIndex(src);
  // Hard caps per category, far above what callers keep (analyzeJs
  // slices to 50/20/10/30/20): a crafted bundle must not make us
  // collect — and dedupe-key — hundreds of thousands of artefacts,
  // and a secret/source-map value is evidence, not a megabyte string.
  const CAPS = { endpoints: 1000, secrets: 500, sourceMaps: 200, routes: 1000, comments: 100 };
  const endpoints = [];
  for (const re of [ENDPOINT_RE, FETCH_CALL_RE]) {
    if (endpoints.length >= CAPS.endpoints) break;
    re.lastIndex = 0;
    for (const m of src.matchAll(re)) {
      if (endpoints.length >= CAPS.endpoints) break;
      const value = (m[1] ?? '').trim();
      if (value.length > 3) endpoints.push({ value, where: `${where}:${lineNo(m.index ?? 0)}` });
    }
  }
  const secrets = [];
  for (const { name, re } of SECRET_PATTERNS) {
    if (secrets.length >= CAPS.secrets) break;
    re.lastIndex = 0;
    for (const m of src.matchAll(re)) {
      if (secrets.length >= CAPS.secrets) break;
      const value = (m[1] ?? m[0]).trim().slice(0, 512);
      if (value.length >= 4) secrets.push({ pattern: name, value, where: `${where}:${lineNo(m.index ?? 0)}` });
    }
  }
  const sourceMaps = [];
  for (const m of src.matchAll(/[#*]\s*sourceMappingURL=(\S+)/g)) {
    if (sourceMaps.length >= CAPS.sourceMaps) break;
    sourceMaps.push({ value: m[1].trim().slice(0, 512), where: `${where}:${lineNo(m.index ?? 0)}` });
  }
  const routes = [];
  HIDDEN_ROUTE_RE.lastIndex = 0;
  for (const m of src.matchAll(HIDDEN_ROUTE_RE)) {
    if (routes.length >= CAPS.routes) break;
    routes.push({ value: m[0].trim(), where: `${where}:${lineNo(m.index ?? 0)}` });
  }
  const comments = [];
  for (const m of src.matchAll(/<!--([\s\S]{0,300}?)-->|\/\/([^\n]{0,200})|\/\*([\s\S]{0,300}?)\*\//g)) {
    if (comments.length >= CAPS.comments) break;
    const body = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (body && COMMENT_HINT_RE.test(body)) comments.push({ value: body.slice(0, 200), where: `${where}:${lineNo(m.index ?? 0)}` });
  }
  return {
    endpoints: dedupe(endpoints),
    secrets: dedupe(secrets, (x) => `${x.pattern}:${x.value}`),
    sourceMaps: dedupe(sourceMaps),
    routes: dedupe(routes),
    comments: dedupe(comments).slice(0, 20),
  };
}

/** Same-origin script URLs + inline scripts + HTML comments of a page. */
function pageScripts(html, pageUrl) {
  const pageHost = hostOf(pageUrl);
  const scripts = [];
  const skipped = [];
  for (const m of String(html).matchAll(/<script[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/gi)) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith('data:')) continue;
    let abs;
    try {
      abs = new URL(raw, pageUrl).toString();
    } catch {
      continue;
    }
    if (hostOf(abs) === pageHost) scripts.push(abs);
    else skipped.push(abs);
  }
  const inline = [];
  for (const m of String(html).matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (m[1].trim()) inline.push(m[1]);
  }
  return { scripts: [...new Set(scripts)], skipped, inline };
}

/**
 * JS analysis of one in-scope page: fetches the page, then its same-origin
 * scripts (bounded), and extracts endpoints, secret shapes, source maps,
 * hidden routes and comment hints. Cross-origin (CDN) scripts are listed as
 * skipped, never fetched — the scope guard only covers the target's own host.
 */
export async function analyzeJs(url, { maxScripts = 8, assertScope = null } = {}) {
  if (assertScope) await assertScope(url, 'GET');
  const res = await safeFetch(url, { headers: { 'User-Agent': UA }, timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 });
  if (res.status >= 400) return { ok: false, url, status: res.status, note: `The page answered ${res.status}.` };
  const html = res.text();
  const { scripts, skipped, inline } = pageScripts(html, url);
  const merged = { endpoints: [], secrets: [], sourceMaps: [], routes: [], comments: [] };
  const merge = (part) => {
    for (const k of Object.keys(merged)) merged[k].push(...part[k]);
  };
  merge(extractJsArtefacts(html, { where: 'page' }));
  const fetched = [];
  for (const scriptUrl of scripts.slice(0, Math.max(0, maxScripts))) {
    try {
      if (assertScope) await assertScope(scriptUrl, 'GET');
      const r = await safeFetch(scriptUrl, { headers: { 'User-Agent': UA }, timeoutMs: 15000, maxBytes: 512 * 1024 });
      if (r.status >= 400) {
        fetched.push({ url: scriptUrl, ok: false, status: r.status });
        continue;
      }
      const body = r.text();
      fetched.push({ url: scriptUrl, ok: true, bytes: body.length });
      merge(extractJsArtefacts(body, { where: scriptUrl }));
    } catch (err) {
      fetched.push({ url: scriptUrl, ok: false, error: String(err.message ?? err).slice(0, 120) });
    }
  }
  for (const [i, code] of inline.entries()) merge(extractJsArtefacts(code, { where: `inline-script-${i + 1}` }));
  for (const k of Object.keys(merged)) merged[k] = dedupe(merged[k], (x) => `${x.value}@${x.where ?? ''}`);
  return {
    ok: true,
    url,
    status: res.status,
    scripts: fetched,
    skippedCrossOrigin: skipped.slice(0, 20),
    endpoints: merged.endpoints.slice(0, 50),
    secrets: merged.secrets.slice(0, 20),
    sourceMaps: merged.sourceMaps.slice(0, 10),
    routes: merged.routes.slice(0, 30),
    comments: merged.comments.slice(0, 20),
  };
}

/**
 * Public GitHub recon for a target org: lists its PUBLIC repositories via
 * the unauthenticated api.github.com (60 requests/hour, no token), skims
 * READMEs of up to 3 repos for endpoint/secret shapes, and tries the public
 * repository search for a keyword. Code search needs authentication, so it is
 * never attempted — the note says so honestly instead of failing silently.
 */
export async function githubRecon(target, { org, keyword = null } = {}) {
  const cleanOrg = String(org ?? '').trim().replace(/[^A-Za-z0-9_.-]/g, '');
  if (!cleanOrg) throw errors.validation('An organisation name is required (e.g. "paypal")', { field: 'org' });
  const headers = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
  const get = async (u) => {
    const r = await safeFetch(u, { headers, timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 });
    return r;
  };
  const notes = [];
  const orgRes = await get(`https://api.github.com/users/${encodeURIComponent(cleanOrg)}/repos?per_page=20&sort=updated`);
  if (orgRes.status === 404) return { ok: false, org: cleanOrg, target, note: `No public GitHub organisation/user named ${cleanOrg}.` };
  if (orgRes.status === 403) return { ok: false, org: cleanOrg, target, note: 'GitHub rate-limited the public search (60/hour, no login). Try again later.' };
  if (orgRes.status >= 400) return { ok: false, org: cleanOrg, target, note: `GitHub answered ${orgRes.status}.` };
  let repos = [];
  try {
    repos = JSON.parse(orgRes.text() || '[]');
  } catch {
    repos = [];
  }
  const listed = repos.slice(0, 20).map((r) => ({ name: r.name, fullName: r.full_name, description: String(r.description ?? '').slice(0, 200), language: r.language ?? null, url: r.html_url, updatedAt: r.updated_at }));
  // Skim READMEs (public) of the 3 most recently updated repos for hints.
  const readmeHints = [];
  for (const r of listed.slice(0, 3)) {
    try {
      const rr = await get(`https://api.github.com/repos/${encodeURIComponent(cleanOrg)}/${encodeURIComponent(r.name)}/readme`);
      if (rr.status !== 200) continue;
      const text = rr.text();
      const part = extractJsArtefacts(text, { where: `${r.fullName}/README` });
      readmeHints.push({ repo: r.fullName, endpoints: part.endpoints.slice(0, 10), secrets: part.secrets.slice(0, 5) });
    } catch {
      /* a missing README is not a failure */
    }
  }
  let keywordRepos = null;
  if (keyword) {
    const kr = await get(`https://api.github.com/search/repositories?q=${encodeURIComponent(keyword)}+org:${encodeURIComponent(cleanOrg)}&per_page=10`);
    if (kr.status === 200) {
      try {
        keywordRepos = (JSON.parse(kr.text() || '{}').items ?? []).map((r) => ({ name: r.full_name, url: r.html_url, description: String(r.description ?? '').slice(0, 160) }));
      } catch {
        keywordRepos = [];
      }
    } else {
      notes.push(`Repository search for "${keyword}" answered ${kr.status}; listing the org's repos instead.`);
    }
  }
  notes.push('Code search needs a GitHub login, so it is not used — only public repository data, READMEs and search. Nothing here authenticates anywhere.');
  return { ok: true, org: cleanOrg, target, repos: listed, readmeHints, ...(keywordRepos !== null && { keywordRepos }), notes };
}

/**
 * Archived URLs for an in-scope host from the Wayback Machine's public CDX
 * index. Returns only URLs on that host (the index is queried per-host, so
 * nothing out-of-scope can leak in). An archived URL is a lead: test whether
 * it still lives.
 */
export async function waybackUrls(target, { limit = 50 } = {}) {
  const host = hostOf(target);
  if (!host) throw errors.validation('That does not look like a target host', { field: 'target' });
  const n = Math.min(200, Math.max(1, Number(limit) || 50));
  const api = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(host)}/*&output=json&collapse=urlkey&filter=statuscode:200&limit=${n}`;
  const res = await safeFetch(api, { headers: { 'User-Agent': UA }, timeoutMs: 25000, maxBytes: 2 * 1024 * 1024 });
  if (res.status >= 400) return { ok: false, target: host, note: `The Wayback index answered ${res.status}.` };
  let rows = [];
  try {
    rows = JSON.parse(res.text() || '[]');
  } catch {
    return { ok: false, target: host, note: 'The Wayback index returned data that could not be read.' };
  }
  const byUrl = new Map();
  for (const row of rows.slice(1)) {
    const [urlkey, ts, original, mime, status] = row;
    if (!original || hostOf(original) !== host) continue;
    const seen = byUrl.get(original);
    if (!seen) byUrl.set(original, { url: original, firstSeen: ts, lastSeen: ts, status: Number(status) || null, mime: mime ?? null });
    else seen.lastSeen = ts;
  }
  const urls = [...byUrl.values()].sort((a, b) => (a.url < b.url ? -1 : 1));
  return { ok: true, target: host, count: urls.length, urls };
}

// ---------------------------------------------------------------------------
// Parameter discovery (read-only GET probes)
// ---------------------------------------------------------------------------

export const COMMON_PARAMS = [
  'id', 'page', 'q', 'search', 'redirect', 'url', 'callback', 'debug', 'sort', 'filter',
  'token', 'next', 'return', 'lang', 'file', 'user', 'account', 'email', 'amount',
  'price', 'quantity', 'coupon', 'state', 'code',
];

/** Parameter names a page mentions: form inputs, link queries, JS `?name=` strings. */
export function discoverParamsFromHtml(html, pageUrl) {
  const found = new Map(); // name -> source
  const src = String(html ?? '');
  for (const m of src.matchAll(/<input[^>]*\bname\s*=\s*['"]([^'"]+)['"]/gi)) found.set(m[1], 'form');
  for (const m of src.matchAll(/<select[^>]*\bname\s*=\s*['"]([^'"]+)['"]/gi)) found.set(m[1], 'form');
  for (const m of src.matchAll(/<textarea[^>]*\bname\s*=\s*['"]([^'"]+)['"]/gi)) found.set(m[1], 'form');
  for (const m of src.matchAll(/[?&]([A-Za-z_][A-Za-z0-9_]{0,40})=/g)) {
    if (!found.has(m[1])) found.set(m[1], 'link');
  }
  return [...found.entries()].map(([name, source]) => ({ name, source }));
}

/**
 * Parameter discovery for an in-scope URL: reads the page for parameter
 * names, then (read-only GETs) probes each discovered + common name with a
 * marker value and reports which ones changed the response. A changed
 * response is a lead — a parameter the application actually reads.
 */
export async function discoverParams(target, { probe = true, assertScope = null } = {}) {
  const base = new URL(target.includes('://') ? target : `https://${target}`);
  if (assertScope) await assertScope(base.toString(), 'GET');
  const res = await safeFetch(base.toString(), { headers: { 'User-Agent': UA }, timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 });
  if (res.status >= 400) return { ok: false, target: base.toString(), status: res.status, note: `The page answered ${res.status}.` };
  const html = res.text();
  const discovered = discoverParamsFromHtml(html, base.toString());
  const names = [...new Map([...discovered.map((d) => [d.name, d.source]), ...COMMON_PARAMS.map((n) => [n, 'common'])]).entries()]
    .slice(0, 20)
    .map(([name, source]) => ({ name, source }));
  const baseline = { status: res.status, length: html.length };
  if (!probe) return { ok: true, target: base.toString(), baseline, params: names.map((n) => ({ ...n, changed: null })), probed: false };
  const params = [];
  for (const { name, source } of names) {
    const probeUrl = new URL(base.toString());
    probeUrl.searchParams.set(name, 'B0SSMARKER');
    try {
      if (assertScope) await assertScope(probeUrl.toString(), 'GET');
      const r = await safeFetch(probeUrl.toString(), { headers: { 'User-Agent': UA }, timeoutMs: 12000, maxBytes: 512 * 1024 });
      const body = r.text();
      const changed = r.status !== baseline.status || Math.abs(body.length - baseline.length) > 50;
      params.push({ name, source, changed, status: r.status, length: body.length, reflectsMarker: body.includes('B0SSMARKER') });
    } catch (err) {
      params.push({ name, source, changed: null, error: String(err.message ?? err).slice(0, 120) });
    }
  }
  return { ok: true, target: base.toString(), baseline, params, probed: true };
}

// ---------------------------------------------------------------------------
// Ownership check: lets a user hunt their OWN site without a bug bounty program
// ---------------------------------------------------------------------------

/** Deterministic per-user, per-domain token (nothing to store). */
export function ownershipToken(userId, domain) {
  const mac = crypto.createHmac('sha256', config.URL_SIGNING_SECRET || 'b0ss').update(`own:${userId}:${String(domain).toLowerCase()}`).digest('hex');
  return `b0ss-verify=${mac.slice(0, 32)}`;
}

/**
 * Looks for the token as a DNS TXT record on the domain (or _b0ss.<domain>),
 * or in https://<domain>/.well-known/b0ss-verify.txt. Returns how it was found.
 */
export async function checkOwnership(userId, domain) {
  const host = String(domain).toLowerCase();
  const token = ownershipToken(userId, host);
  for (const name of [host, `_b0ss.${host}`]) {
    try {
      const txt = (await resolver.resolveTxt(name)).map((r) => r.join(''));
      if (txt.some((v) => v.trim() === token)) return { verified: true, method: `dns_txt:${name}` };
    } catch {
      /* no TXT here */
    }
  }
  for (const url of [`https://${host}/.well-known/b0ss-verify.txt`, `http://${host}/.well-known/b0ss-verify.txt`]) {
    try {
      const res = await safeFetch(url, { timeoutMs: 10000, maxBytes: 4096 });
      if (res.status === 200 && res.text().includes(token)) return { verified: true, method: `file:${url}` };
    } catch {
      /* not reachable */
    }
  }
  return { verified: false };
}
