/**
 * Asset-exact scope matching (Cycle 13) — pure, no I/O.
 *
 * An asset authorises exactly what it names:
 *  - `https://api.example.com/app`  -> that scheme, that host, port 443
 *    (the scheme default), paths under `/app` (segment boundary: `/app`
 *    and `/app/x`, never `/apple`).
 *  - `api.example.com`              -> that host only (NOT subdomains),
 *    any scheme/port/path (the identifier does not name them).
 *  - `api.example.com:8443/admin`   -> that host, port 8443, `/admin` prefix.
 *  - `*.example.com`                -> subdomains only, never the apex.
 *    A scheme/port/path may ride along: `https://*.example.com/app`.
 *  - `203.0.113.0/24`, `2001:db8::/32` -> CIDR membership (IP targets only).
 * Non-network asset types (android/ios/source_code/hardware) never match a
 * network target, however host-like their identifier looks.
 *
 * Targets are parsed the same way. A bare host (`api.example.com`) names
 * only a host — scheme/port/path are unspecified and match any asset for
 * that host (host-level tools: DNS, TLS). A target that names a scheme,
 * port or path is checked against every dimension it names, and an asset
 * that names a scheme/port/path only authorises targets that match it.
 *
 * IP hosts compare by address, not spelling: the translated forms of an
 * IPv4 address (`::ffff:a.b.c.d`, `::ffff:0:a.b.c.d`, `64:ff9b::a.b.c.d`)
 * are the same host for allow and deny, host and CIDR alike. The deny
 * side additionally sees through relay embeddings (6to4 `2002:xxxx::`,
 * Teredo, ISATAP, local-use NAT64 `64:ff9b:1::/48`), which embed the
 * v4 address but are not the same host, so an allow never widens to them.
 *
 * Tricks never match: userinfo (`https://in-scope@evil`), backslashes,
 * whitespace/control characters, percent-encoded hosts, and any path
 * whose fully-decoded form (every encoding layer peeled, `%252e`
 * included) contains a backslash or dot segment, non-http(s) schemes.
 * Percent-encoded ordinary characters are decoded once before the
 * path-prefix check, so `/%61dmin` is `/admin` for both
 * allow and deny. The deny side additionally resolves dot segments and
 * `;path-params`, and sees through trick-laden targets the strict parse
 * rejects, so a deny cannot be dodged by encoding.
 */
import net from 'node:net';

const NON_NETWORK_TYPES = new Set(['android', 'ios', 'source_code', 'hardware']);
// Null-prototype: a scheme of "constructor" must not resolve through
// Object.prototype and parse as a valid http/https asset (port = Object).
const DEFAULT_PORTS = Object.assign(Object.create(null), { http: 80, https: 443 });

function hasTrickChars(raw) {
  return /[\s\\\u0000-\u001f\u007f]/.test(raw);
}

/** Decode percent-escapes once; null on malformed escapes. */
function decodeOnce(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

/**
 * Canonical path for prefix matching, or null when the path carries an
 * encoded separator/dot trick. Repeated slashes collapse; a trailing
 * slash (except root) is dropped so `/app/` == `/app`.
 */
export function canonicalPath(rawPath) {
  let path = String(rawPath ?? '/');
  if (!path.startsWith('/')) path = `/${path}`;
  // Encoded separator/dot tricks at ANY encoding layer — never guess.
  // Checking only the raw text let /app/%252e%252e/admin through: one
  // decode leaves %2e, and a target (or proxy) that decodes twice
  // resolves it to /admin, outside the /app asset. Peel every layer;
  // if the fully-decoded path contains a backslash or a dot segment
  // (`.`/`..`, `;params` included), some decoding layer can turn it
  // into a path escape, so reject. A merely double-encoded filename
  // (file%252etxt) decodes to no dot segment and stays usable.
  let fullyDecoded = path;
  for (let i = 0; i < 5; i += 1) {
    const next = decodeOnce(fullyDecoded);
    if (next === null) return null;
    if (next === fullyDecoded) break;
    fullyDecoded = next;
  }
  if (/%2f|%5c|%2e/i.test(fullyDecoded)) return null; // still encoded after 5 layers
  if (fullyDecoded.includes('\\')) return null;
  for (const segment of fullyDecoded.split('/')) {
    const clean = segment.split(';')[0];
    if (clean === '.' || clean === '..') return null;
  }
  const decoded = decodeOnce(path);
  if (decoded === null || decoded.includes('\\')) return null;
  path = decoded.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path || '/';
}

/**
 * Decode repeatedly (deny side only: a double-encoded deny still denies),
 * then resolve what a server would resolve: dot segments (`.`/`..`,
 * including the `..;params` form some containers normalise) and
 * `;path-params` (Tomcat-style: /admin;jsessionid=1 IS /admin). Without
 * this, a deny on /admin missed /x/../admin, /%252e%252e/admin,
 * /..;/admin and /admin;jsessionid=1 — all of which can serve /admin.
 */
function canonicalPathDeep(rawPath) {
  let path = String(rawPath ?? '/');
  for (let i = 0; i < 3; i += 1) {
    const next = decodeOnce(path);
    if (next === null || next === path) break;
    path = next;
  }
  path = path.replace(/\\/g, '/');
  const segments = [];
  for (const segment of path.split('/')) {
    // `;path-params` off, then trailing dots/spaces off (IIS-style
    // /admin. and /admin%20 can serve /admin) — but `..` itself is a
    // dot segment first, never stripped into nothing.
    const clean = segment.split(';')[0];
    if (!clean || clean === '.') continue;
    if (clean === '..') {
      segments.pop();
      continue;
    }
    const stripped = clean.replace(/[. ]+$/, '');
    if (stripped) segments.push(stripped);
  }
  return `/${segments.join('/')}`;
}

function pathWithin(prefix, path) {
  if (!prefix || prefix === '/') return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function normalizeHost(host) {
  return String(host ?? '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
}

/**
 * Parse an asset identifier or a target into
 * { scheme, host, port, path, wildcard, cidr } — unspecified dimensions
 * are null. Returns null when unparseable / trick-laden.
 * `port` is the EFFECTIVE port when a scheme is named (default filled).
 */
export function parseScopeRef(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw || hasTrickChars(raw)) return null;

  // Bare IPv6 host (no brackets, no scheme/port/path to disambiguate):
  // `2001:db8::1` names that host. Without this it fell into the
  // scheme-colon rejection below and a deny written this way never hit.
  if (net.isIPv6(raw)) {
    return { scheme: null, host: raw.toLowerCase(), port: null, path: null, wildcard: false, cidr: null };
  }

  // CIDR (v4 or v6): contains '/' with a numeric prefix and an IP base,
  // and no scheme. `example.com/24` is a path, not a CIDR.
  if (!raw.includes('://')) {
    const cidrMatch = raw.match(/^(.+)\/(\d{1,3})$/);
    if (cidrMatch && net.isIP(cidrMatch[1].replace(/^\[|\]$/g, ''))) {
      const base = cidrMatch[1].replace(/^\[|\]$/g, '').toLowerCase();
      const bits = Number(cidrMatch[2]);
      const max = net.isIPv4(base) ? 32 : 128;
      if (bits < 0 || bits > max) return null;
      return { scheme: null, host: null, port: null, path: null, wildcard: false, cidr: { base, bits } };
    }
  }

  let scheme = null;
  let rest = raw;
  const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    if (!DEFAULT_PORTS[scheme]) return null; // only http/https assets/targets
    rest = raw.slice(schemeMatch[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(\/|$)/.test(raw)) {
    // `javascript:...`, `data:...`, `host:path` — not a network ref.
    // (host:port and [v6]:port pass through to URL parsing below.)
    if (!raw.startsWith('[')) return null;
  }

  let wildcard = false;
  if (rest.startsWith('*.')) {
    wildcard = true;
    rest = rest.slice(2);
  }
  if (!rest || rest.startsWith('.') || rest.includes('..')) return null;

  // Percent-encoded host trick: URL would silently decode %61 -> a.
  const rawAuthority = rest.split(/[/?#]/)[0];
  if (rawAuthority.includes('%')) return null;
  let url;
  try {
    url = new URL(`https://${rest}`);
  } catch {
    return null;
  }
  if (url.username || url.password) return null; // userinfo trick
  const host = normalizeHost(url.hostname);
  if (!host || host.includes('%')) return null;
  if (!net.isIP(host) && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) return null;

  // Explicit port in the raw text (URL drops scheme-default ports, so
  // read it from the authority before URL canonicalisation hides it).
  const authority = rest.split(/[/?#]/)[0];
  const portMatch = authority.match(/:(\d{1,5})$/);
  let port = portMatch ? Number(portMatch[1]) : null;
  if (port !== null && (port < 1 || port > 65535)) return null;
  if (scheme && port === null) port = DEFAULT_PORTS[scheme];

  // Path: named only when the ref actually carries one beyond '/'.
  let path = null;
  if (url.pathname && url.pathname !== '/') {
    path = canonicalPath(url.pathname);
    if (path === null) return null;
  }
  return { scheme, host, port, path, wildcard, cidr: null };
}

/** IPv6 (or v4) address -> BigInt, or null. Handles :: and v4-mapped tails. */
export function ipToBigInt(ip) {
  const raw = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(raw)) {
    return raw.split('.').reduce((n, part) => (n << 8n) + BigInt(Number(part)), 0n);
  }
  if (!net.isIPv6(raw)) return null;
  let addr = raw;
  // Embedded IPv4 tail (::ffff:1.2.3.4) -> two hex groups.
  const v4Tail = addr.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const n = ipToBigInt(v4Tail[1]);
    const hi = Number((n >> 16n) & 0xffffn).toString(16);
    const lo = Number(n & 0xffffn).toString(16);
    addr = `${addr.slice(0, v4Tail.index)}${hi}:${lo}`;
  }
  const [leftRaw, rightRaw] = addr.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
  if (rightRaw === undefined && left.length !== 8) return null;
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) + BigInt(parseInt(g, 16));
  }
  return value;
}

// Top-96 prefixes whose low 32 bits ARE an IPv4 address reaching the same
// host: v4-mapped ::ffff:0:0/96, v4-translated ::ffff:0:0:0/96 and the
// NAT64 well-known prefix 64:ff9b::/96. (The deprecated v4-compatible
// ::/96 is excluded: ::1 must never canonicalise to 0.0.0.1.)
const V4_TRANSLATION_TOP96 = [0xffffn, 0xffff0000n, ipToBigInt('64:ff9b::') >> 32n];

/** Embedded IPv4 value (32-bit BigInt) of a translated IPv6 form, or null. */
function embeddedV4Value(ip, { relayForms = false } = {}) {
  const raw = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!net.isIPv6(raw)) return null;
  const value = ipToBigInt(raw);
  if (value === null) return null;
  if (V4_TRANSLATION_TOP96.includes(value >> 32n)) return value & 0xffffffffn;
  // Relay forms embed a v4 address without being the same host, so they
  // count on the deny side only — an allow must never widen to them:
  // 6to4 2002::/16 (v4 in bits 16..48), Teredo 2001:0000::/32 (client v4
  // XOR-obfuscated in the low 32 bits), ISATAP (interface id 0000:5efe
  // followed by the v4 address), and the local-use NAT64 prefix
  // 64:ff9b:1::/48 (RFC 6052 /48 embedding: v4 high 16 bits at bits
  // 48..64, a reserved octet, then the low 16 bits at bits 72..88 —
  // the SSRF guard blocks the whole /48, but a scope deny must not be
  // dodged by this spelling either; reserved octet and suffix are
  // ignored here so a non-conforming spelling still denies).
  if (relayForms) {
    if ((value >> 80n) === 0x0064ff9b0001n) {
      return (((value >> 64n) & 0xffffn) << 16n) | ((value >> 40n) & 0xffffn);
    }
    if ((value >> 112n) === 0x2002n) return (value >> 80n) & 0xffffffffn;
    if ((value >> 96n) === 0x20010000n) return (~value) & 0xffffffffn;
    if (((value >> 32n) & 0xffffffffn) === 0x5efen) return value & 0xffffffffn;
  }
  return null;
}

function v4String(value) {
  const n = Number(value);
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/**
 * Canonical host for comparison: translated IPv6 forms collapse to their
 * IPv4 address, other IPv6 to a value key (spelling variants of one
 * address compare equal), everything else unchanged.
 */
function canonicalIpHost(host, opts = {}) {
  const raw = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  const embedded = embeddedV4Value(raw, opts);
  if (embedded !== null) return v4String(embedded);
  if (net.isIPv6(raw)) {
    const value = ipToBigInt(raw);
    if (value !== null) return `v6:${value.toString(16)}`;
  }
  return raw;
}

/** Every (value,totalBits) spelling of one IP address. */
function ipRepresentations(ip, opts = {}) {
  const raw = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  const value = ipToBigInt(raw);
  if (value === null) return [];
  if (net.isIPv4(raw)) {
    // A v4 address also lives at its translated IPv6 spellings, so a
    // ::ffff:0:0/96 (or NAT64 /96) CIDR contains it.
    return [
      { value, totalBits: 32 },
      ...V4_TRANSLATION_TOP96.map((top96) => ({ value: (top96 << 32n) | value, totalBits: 128 })),
    ];
  }
  const reps = [{ value, totalBits: 128 }];
  const embedded = embeddedV4Value(raw, opts);
  if (embedded !== null) reps.push({ value: embedded, totalBits: 32 });
  return reps;
}

/** Every (base,bits,totalBits) spelling of one CIDR. */
function cidrRepresentations(cidr) {
  const base = ipToBigInt(cidr.base);
  if (base === null) return [];
  const totalBits = net.isIPv4(String(cidr.base).replace(/^\[|\]$/g, '')) ? 32 : 128;
  const reps = [{ base, bits: cidr.bits, totalBits }];
  // A translated-form CIDR at /96 or longer is an IPv4 CIDR in disguise
  // (::ffff:93.184.216.0/120 == 93.184.216.0/24) — spell it that way too,
  // so it meets NAT64/mapped targets on their embedded v4 value.
  if (totalBits === 128 && cidr.bits >= 96 && V4_TRANSLATION_TOP96.includes(base >> 32n)) {
    reps.push({ base: base & 0xffffffffn, bits: cidr.bits - 96, totalBits: 32 });
  }
  return reps;
}

export function cidrContains(cidr, ip, opts = {}) {
  const ipReps = ipRepresentations(ip, opts);
  if (!ipReps.length) return false;
  return cidrRepresentations(cidr).some(({ base, bits, totalBits }) => {
    if (bits < 0 || bits > totalBits) return false;
    return ipReps.some((rep) => {
      if (rep.totalBits !== totalBits) return false;
      if (bits === 0) return true;
      const shift = BigInt(totalBits - bits);
      return (base >> shift) === (rep.value >> shift);
    });
  });
}

function hostMatches(assetRef, targetHost) {
  const target = canonicalIpHost(targetHost);
  if (assetRef.wildcard) {
    // Subdomains only — a wildcard never authorises its own apex.
    return target !== assetRef.host && target.endsWith(`.${assetRef.host}`);
  }
  return target === canonicalIpHost(assetRef.host);
}

/**
 * Does this scope asset authorise this target?
 * asset: { identifier, assetType } or a bare identifier string.
 * target: URL or bare host[:port][/path].
 * opts.hostOnly: host-level tools (DNS/TLS/port) — scheme/path of the
 *   asset do not bind, but host/wildcard/CIDR still do; opts.port, when
 *   given, must still match an asset that names a port.
 */
export function assetMatchesTarget(asset, target, { hostOnly = false, port = null } = {}) {
  const identifier = typeof asset === 'string' ? asset : asset?.identifier;
  const assetType = typeof asset === 'string' ? null : String(asset?.assetType ?? '').toLowerCase();
  if (assetType && NON_NETWORK_TYPES.has(assetType)) return false;
  const a = parseScopeRef(identifier);
  const t = parseScopeRef(target);
  if (!a || !t) return false;

  if (a.cidr) {
    return Boolean(t.host) && net.isIP(t.host) && cidrContains(a.cidr, t.host)
      && (port === null || a.port === null || port === a.port);
  }
  if (t.cidr || !t.host) return false;
  if (!hostMatches(a, t.host)) return false;
  if (hostOnly) {
    return port === null || a.port === null || Number(port) === a.port;
  }
  // Scheme: an asset naming one authorises only that scheme. A bare-host
  // target names no scheme (host-level check) and matches either.
  if (a.scheme && t.scheme && a.scheme !== t.scheme) return false;
  if (a.scheme && !t.scheme && t.port !== null && t.port !== a.port) return false;
  // Port: an asset naming one (explicitly or via scheme default)
  // authorises only that effective port. Bare-host targets name none.
  if (a.port !== null && t.port !== null && a.port !== t.port) return false;
  if (a.port !== null && t.scheme && t.port === null) return false;
  // Path prefix with segment boundary. A target naming no path is a
  // host-level check; a target naming one must sit under the prefix.
  if (a.path && t.path && !pathWithin(a.path, t.path)) return false;
  if (a.path && t.scheme && !t.path) return false; // URL target at root is outside /app
  return true;
}

/**
 * Deny-rule matching — deliberately BROADER than allow matching (fail
 * closed): a deny for a host covers its subdomains, a wildcard deny
 * covers the apex too, scheme/port on the deny identifier do not narrow
 * it (https deny also denies http), the path prefix is compared after
 * deep decoding, and a method-scoped deny matches when the caller's
 * method is unknown. Deny always wins.
 * rule: { identifier|host, pathPrefix?, methods? }
 */
export function matchesDenyRef(rule, { url = null, host = null, method = null } = {}) {
  if (!rule) return false;
  const identifier = String(rule.identifier ?? rule.host ?? '').trim();
  if (!identifier) return false;
  const targetRaw = url ?? host ?? '';
  const t = parseScopeRef(targetRaw);
  const a = parseScopeRef(identifier);
  // A trick-laden target (percent-encoded host, `..;` segment, userinfo)
  // fails the strict parse, but the deny side must still see it: extract
  // host/path leniently the way a URL parser would, so the deny cannot be
  // dodged by making the target unparseable. rawPath stays null when no
  // path could be extracted at all (unknown path = cannot prove the
  // request sits outside a path-scoped deny, so the deny stands).
  let targetHost = t && !t.cidr ? t.host : null;
  let rawPath = null;
  try {
    const s = String(targetRaw);
    const parsed = new URL(s.includes('://') ? s : `https://${s.replace(/^\/\//, '')}`);
    if (!targetHost) targetHost = normalizeHost(parsed.hostname) || null;
    rawPath = parsed.pathname;
  } catch {
    rawPath = t && !t.cidr ? '/' : null;
  }
  if (!targetHost && host) targetHost = normalizeHost(host) || null;
  if (!targetHost) return false;
  // Deny compares addresses, not spellings, and sees through 6to4 too:
  // a v4 deny must catch ::ffff:/NAT64/2002: forms of the same address,
  // and a deny written in one of those forms must catch the plain v4.
  const targetCanon = canonicalIpHost(targetHost, { relayForms: true });
  if (!a) {
    // Unparseable deny identifier: exact host-string hit, or the same
    // IP address in another spelling.
    const bare = identifier.replace(/^\*\./, '');
    if (net.isIP(bare.replace(/^\[|\]$/g, ''))) {
      return targetCanon === canonicalIpHost(bare, { relayForms: true });
    }
    return targetHost === normalizeHost(bare);
  }
  if (a.cidr) {
    if (!(net.isIP(targetHost) && cidrContains(a.cidr, targetHost, { relayForms: true }))) return false;
  } else {
    const ruleCanon = canonicalIpHost(a.host, { relayForms: true });
    if (!(targetCanon === ruleCanon || targetCanon.endsWith(`.${ruleCanon}`))) return false;
  }
  const rulePath = canonicalPathDeep(rule.pathPrefix ?? a.path ?? '/');
  if (rulePath !== '/') {
    // Target path deep-decoded + dot-segment resolved; a bare-host
    // target has path '/', so a path-scoped deny does not veto
    // host-level tools.
    if (rawPath !== null && !pathWithin(rulePath, canonicalPathDeep(rawPath))) return false;
  }
  if (Array.isArray(rule.methods) && rule.methods.length && method) {
    if (!rule.methods.map((m) => String(m).toUpperCase()).includes(String(method).toUpperCase())) return false;
  }
  return true;
}
