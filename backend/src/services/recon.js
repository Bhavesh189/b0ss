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
import { assertPublicHost, safeFetch } from './scope.js';

const UA = 'B0SS-Hunter/1.0 (authorised security research)';

// DNS answers must never hang a hunt: short per-query timeouts.
const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
const withTimeout = (p, ms, fallback) => Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms).unref())]);
const lookupAll = (host) => withTimeout(dns.lookup(host, { all: true, verbatim: true }).catch(() => []), 5000, []);

/** Resolves a host to its public IPv4/IPv6 addresses (internal ones dropped). */
export async function publicAddresses(host) {
  if (!config.ALLOW_PRIVATE_NETWORK_TARGETS) await assertPublicHost(host);
  if (net.isIP(host)) return [host];
  const all = await lookupAll(host);
  if (config.ALLOW_PRIVATE_NETWORK_TARGETS) return all.map((a) => a.address);
  return all.map((a) => a.address).filter((ip) => !isInternal(ip));
}

function isInternal(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('::ffff:');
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
    if (uddg) url = decodeURIComponent(uddg[1]);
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

export async function httpProbe(target) {
  const raw = String(target).trim();
  const urls = raw.includes('://') ? [raw] : [`https://${raw}`, `http://${raw}`];
  const out = [];
  for (const url of urls) {
    const started = Date.now();
    try {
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
