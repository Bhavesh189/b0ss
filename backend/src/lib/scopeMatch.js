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
 * Tricks never match: userinfo (`https://in-scope@evil`), backslashes,
 * whitespace/control characters, percent-encoded hosts, encoded slash /
 * backslash / dot in the path, non-http(s) schemes. Percent-encoded
 * ordinary characters are decoded once before the path-prefix check, so
 * `/%61dmin` is `/admin` for both allow and deny.
 */
import net from 'node:net';

const NON_NETWORK_TYPES = new Set(['android', 'ios', 'source_code', 'hardware']);
const DEFAULT_PORTS = { http: 80, https: 443 };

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
  if (/%2f|%5c|%2e/i.test(path)) return null; // encoded / \ . — never guess
  const decoded = decodeOnce(path);
  if (decoded === null || decoded.includes('\\')) return null;
  path = decoded.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path || '/';
}

/** Decode repeatedly (deny side only: a double-encoded deny still denies). */
function canonicalPathDeep(rawPath) {
  let path = String(rawPath ?? '/');
  for (let i = 0; i < 3; i += 1) {
    const next = decodeOnce(path);
    if (next === null || next === path) break;
    path = next;
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path || '/';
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

export function cidrContains(cidr, ip) {
  const base = ipToBigInt(cidr.base);
  const value = ipToBigInt(ip);
  if (base === null || value === null) return false;
  const totalBits = net.isIPv4(cidr.base) ? 32 : 128;
  if ((totalBits === 32) !== Boolean(net.isIPv4(String(ip).replace(/^\[|\]$/g, '')))) return false;
  if (cidr.bits === 0) return true;
  const shift = BigInt(totalBits - cidr.bits);
  return (base >> shift) === (value >> shift);
}

function hostMatches(assetRef, targetHost) {
  if (assetRef.wildcard) {
    // Subdomains only — a wildcard never authorises its own apex.
    return targetHost !== assetRef.host && targetHost.endsWith(`.${assetRef.host}`);
  }
  return targetHost === assetRef.host;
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
  if (!t || t.cidr) {
    // Unparseable target: deny only on an exact host-string hit.
    return Boolean(host) && normalizeHost(host) === normalizeHost(identifier.replace(/^\*\./, ''));
  }
  const a = parseScopeRef(identifier);
  if (!a) return false;
  if (a.cidr) {
    if (!(t.host && net.isIP(t.host) && cidrContains(a.cidr, t.host))) return false;
  } else {
    if (!t.host) return false;
    const base = a.host;
    if (!(t.host === base || t.host.endsWith(`.${base}`))) return false;
  }
  const rulePath = rule.pathPrefix ? canonicalPathDeep(rule.pathPrefix) : a.path;
  if (rulePath && rulePath !== '/') {
    // Target path deep-decoded; a bare-host target has no path, so a
    // path-scoped deny does not veto host-level tools.
    const rawPath = (() => {
      try {
        const s = String(targetRaw);
        return new URL(s.includes('://') ? s : `https://${s}`).pathname;
      } catch {
        return '/';
      }
    })();
    if (!pathWithin(rulePath, canonicalPathDeep(rawPath))) return false;
  }
  if (Array.isArray(rule.methods) && rule.methods.length && method) {
    if (!rule.methods.map((m) => String(m).toUpperCase()).includes(String(method).toUpperCase())) return false;
  }
  return true;
}
