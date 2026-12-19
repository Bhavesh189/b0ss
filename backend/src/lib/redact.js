/**
 * Secret redaction for anything that might be logged or shown.
 *
 * Two layers:
 *  1. exact values: the server's own secrets (AI key, relay token, JWT and
 *     signing secrets...) are replaced wherever they appear;
 *  2. shapes: strings that look like API keys or bearer tokens (sk-..., AIza...,
 *     ghp_..., JWTs, "Bearer xxx", key=value pairs) are masked too.
 */
const SECRET_ENV_KEYS = [
  'AI_API_KEY', 'AI_RELAY_TOKEN', 'JWT_SECRET', 'ENCRYPTION_KEY', 'URL_SIGNING_SECRET',
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
  'MONGODB_URI', 'SLACK_CLIENT_SECRET', 'NOTION_CLIENT_SECRET', 'GITHUB_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET',
  'CONTROL_TOKEN', 'CONTROL_SIGNING_SECRET', 'SMTP_PASS', 'SMTP_PASSWORD',
  // Every other secret the server actually holds (config/env.js): the
  // exact-value layer only masks what is listed here, so a Groq STT key
  // or Resend key leaking into a log/tool result stayed readable.
  'STT_API_KEY', 'TTS_API_KEY', 'IMAGE_GEN_API_KEY', 'WEB_SEARCH_API_KEY',
  'RESEND_API_KEY', 'VAPID_PRIVATE_KEY',
];

const PATTERNS = [
  /\b(sk|pk|rk)[-_](live|test|proj)?[-_]?[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Stripe style
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google API keys
  /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, // GitHub tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWTs
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|token|authorization|cookie|session(?:id)?|x-api-key)["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi,
  /(mongodb(?:\+srv)?:\/\/[^:\s/]+:)[^@\s]+@/gi,
  /\bgsk_[A-Za-z0-9_-]{20,}\b/g, // Groq (call speech-to-text / TTS)
  /\bre_[A-Za-z0-9_-]{20,}\b/g, // Resend
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\b(?:glpat-|hf_|npm_)[A-Za-z0-9_-]{20,}\b/g, // GitLab / HuggingFace / npm
];

// PEM private keys are handled by redactPemPrivateKeys below, not a
// pattern here: a bounded [\s\S]{0,N} body fails OPEN — a key longer
// than N (or unterminated in a long response) matches nothing and the
// whole key reaches logs/evidence verbatim.
const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----END ';
// Label window only ("RSA ", "OPENSSH ", padded spaces): checking a
// bounded slice per marker keeps the scan single-pass even on text
// full of BEGIN markers, while the key body itself has no size cap.
const PEM_LABEL_RE = /^-----BEGIN [A-Z ]{0,4000}PRIVATE KEY-----/;
const PEM_END_LABEL_RE = /^-----END [A-Z ]{0,4000}PRIVATE KEY-----/;

/**
 * Masks every PEM private key at any size. A key with no END marker is
 * masked to the end of the text (fail closed — the rest may be key
 * material); non-private blocks (certificates) stay readable.
 */
function redactPemPrivateKeys(text) {
  if (!text.includes(PEM_BEGIN)) return text;
  let out = '';
  let pos = 0;
  for (;;) {
    const begin = text.indexOf(PEM_BEGIN, pos);
    if (begin === -1) return out + text.slice(pos);
    const head = PEM_LABEL_RE.exec(text.slice(begin, begin + 4096));
    if (!head) {
      // BEGIN CERTIFICATE and friends: keep the text, scan on past it.
      out += text.slice(pos, begin + PEM_BEGIN.length);
      pos = begin + PEM_BEGIN.length;
      continue;
    }
    out += `${text.slice(pos, begin)}[redacted]`;
    // Skip to just past the matching END marker, if there is one.
    let scan = begin + head[0].length;
    pos = text.length;
    for (;;) {
      const end = text.indexOf(PEM_END, scan);
      if (end === -1) break;
      const tail = PEM_END_LABEL_RE.exec(text.slice(end, end + 4096));
      if (tail) {
        pos = end + tail[0].length;
        break;
      }
      scan = end + PEM_END.length;
    }
    if (pos >= text.length) return out;
  }
}

function exactSecrets() {
  return SECRET_ENV_KEYS.map((k) => process.env[k]).filter((v) => typeof v === 'string' && v.length >= 8);
}

/** Returns the text with secrets masked as [redacted]. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = redactPemPrivateKeys(text);
  for (const v of exactSecrets()) if (out.includes(v)) out = out.split(v).join('[redacted]');
  for (const re of PATTERNS) {
    out = out.replace(re, (m, ...groups) => {
      // Keep the "key=" / "mongodb://user:" prefix when the pattern captured it.
      const prefix = typeof groups[0] === 'string' && m.startsWith(groups[0]) && /[:=]\s*["']?$|:$/.test(groups[0]) ? groups[0] : '';
      return `${prefix}[redacted]${m.endsWith('@') ? '@' : ''}`;
    });
  }
  return out;
}

/**
 * Deep copy of a value with every string redacted (objects/arrays up to
 * depth 6). Past the cap the subtree is replaced, NEVER returned raw —
 * a credential buried deeper than the cap used to leak verbatim, and a
 * circular structure came back still circular (JSON.stringify in the
 * logging path throws). Shared non-circular references redact fully in
 * every place they appear.
 */
export function redactDeep(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value);
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: redactSecrets(value.message), code: value.code };
  if (depth > 6) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1, seen);
    return out;
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Path-segment secrets (Cycle 17): credentials hide in URL paths too —
// /reset/<token>, /verify/<code>, /magic/<jwt>, /download/<signed-key>.
// Query redaction alone left those on disk in graph keys, evidence URLs,
// findings targets and hunt logs. A segment is secret-shaped when its
// predecessor names a credential flow, or when the segment itself looks
// like a token/key/email rather than a readable route word.
// ---------------------------------------------------------------------------

const SECRET_CONTEXT_SEGMENTS = new Set([
  'reset', 'verify', 'verification', 'confirm', 'confirmation', 'activate',
  'activation', 'magic', 'invite', 'invitation', 'token', 'auth', 'otp',
  'code', 'key', 'secret', 'session', 'password', 'passwd', 'credential',
  'credentials', 'signed', 'signature', 'share', 'download', 'access',
  'login', 'recover', 'recovery', 'unlock', 'approve', 'callback',
]);
const TOKEN_PREFIX_RE = /^(sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|AIza|xox[baprs]|AKIA|ASIA)[-_]/;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const EMAIL_SEGMENT_RE = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;

/**
 * True when one decoded path segment must never be stored/shown raw.
 * `prevSegment` is the decoded predecessor ('' at the root): a short
 * opaque value after /reset/ is a credential even when it is too short
 * to look token-shaped on its own. Plain route words (users, settings,
 * oauth2callback, password-reset) stay readable; numeric/uuid ids are
 * object identity, not secrets, and are handled by the caller's
 * templating — except in a secret context, where they are codes.
 */
export function isSecretPathSegment(segment, prevSegment = '') {
  const seg = String(segment ?? '');
  if (!seg) return false;
  const prevParts = String(prevSegment ?? '').toLowerCase().split(/[-_]/).filter(Boolean);
  const stem = seg.includes('.') ? seg.slice(0, seg.lastIndexOf('.')) : seg;
  if (prevParts.some((p) => SECRET_CONTEXT_SEGMENTS.has(p))) {
    // /auth/login, /password/reset are routes, not values.
    if (/^[a-z][a-z-]{1,30}$/.test(seg) && !/\d/.test(seg)) return false;
    return true;
  }
  // UUID / long-hex object ids are identity, not credentials (graph
  // templates them as {uuid}/{hex}; evidence keeps them as proof).
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stem)) return false;
  if (/^[0-9a-f]{16,}$/i.test(stem)) return false;
  if (EMAIL_SEGMENT_RE.test(seg)) return true;
  if (TOKEN_PREFIX_RE.test(seg)) return true;
  if (JWT_SEGMENT_RE.test(seg)) return true;
  if (seg.includes('=')) return true; // key=value smuggled into a segment
  const hasDigit = /\d/.test(stem);
  const hasLower = /[a-z]/.test(stem);
  const hasUpper = /[A-Z]/.test(stem);
  // Opaque mixed-case token: 16+ chars with digit+upper+lower is not a
  // route word (camelCase routes with digits that long are vanishingly
  // rare; hyphenated slugs are excluded by the charset test).
  if (/^[A-Za-z0-9_-]+$/.test(stem) && stem.length >= 16 && hasDigit && hasLower && hasUpper) return true;
  // Long alphanumeric blob with a digit: session/reset keys, signed ids.
  if (/^[A-Za-z0-9_-]+$/.test(stem) && stem.length >= 20 && hasDigit && (hasLower || hasUpper)) return true;
  // Very long single segment with no slug structure: never a route word.
  if (stem.length > 64 && !stem.includes('-')) return true;
  return false;
}

/**
 * URL string with secret path segments replaced by {secret} (query and
 * userinfo handling lives in redactUrlString; combine both). Non-URL
 * text is returned with secret shapes masked only.
 */
export function redactUrlPathSecrets(raw) {
  const text = String(raw ?? '');
  try {
    const url = new URL(text);
    const parts = url.pathname.split('/');
    let prev = '';
    // Placeholder first: assigning '{secret}' to url.pathname would
    // percent-encode the braces (%7Bsecret%7D).
    url.pathname = parts.map((part) => {
      if (!part) return part;
      let decoded = part;
      try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
      const secret = isSecretPathSegment(decoded, prev);
      prev = decoded;
      return secret ? '__b0ss_secret__' : part;
    }).join('/');
    return url.toString().split('__b0ss_secret__').join('{secret}');
  } catch {
    return redactSecrets(text);
  }
}

/** True when a string contains one of the server's own secret values. */
export function containsServerSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  return exactSecrets().some((v) => text.includes(v));
}

/**
 * Masks ONLY the server's own secret values (deep). Used on agent tool results:
 * the hunter must still see keys it finds on a target (that is a finding), but
 * never B0SS's own AI key, relay token or signing secrets.
 */
export function maskServerSecrets(value, depth = 0) {
  const secrets = exactSecrets();
  if (!secrets.length) return value;
  const mask = (s) => {
    let out = s;
    for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[redacted]');
    return out;
  };
  const walk = (v, d, seen) => {
    if (typeof v === 'string') return mask(v);
    if (!v || typeof v !== 'object') return v;
    if (v instanceof Date || Buffer.isBuffer(v)) return v;
    // Past the cap: replace, never return the raw subtree (a server
    // secret buried deeper used to reach the agent verbatim); cycles
    // collapse instead of coming back still circular.
    if (d > 8) return '[truncated]';
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => walk(x, d + 1, seen));
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, d + 1, seen);
      return out;
    } finally {
      seen.delete(v);
    }
  };
  return walk(value, depth, new WeakSet());
}

// ---------------------------------------------------------------------------
// Log / echo redaction (Cycle 13): credentials must never reach the audit
// log or a tool-result echo, wherever they hide — nested objects, header
// maps at any depth, URL query strings, JSON/form bodies, cookie strings.
// ---------------------------------------------------------------------------

const SENSITIVE_KEY_RE = /(authorization|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|credential|vaultref|session|private[_-]?key|otp|csrf|xsrf)/i;
// Header names that carry credentials even when the key test above misses.
const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth.*|.*token.*|.*secret.*|.*session.*|.*password.*)$/i;
const SENSITIVE_QUERY_RE = /^(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|auth|authorization|bearer|jwt|token|secret|password|passwd|pwd|pass|session|sessionid|key|private[_-]?key|sig|signature|code|otp|credential|client[_-]?secret)$/i;

/** URL string with userinfo and sensitive query values masked. */
export function redactUrlString(raw) {
  const text = String(raw ?? '');
  try {
    const url = new URL(text);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return redactSecrets(text);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) url.searchParams.set(key, '[redacted]');
    }
    // Hash fragments carry credentials too: OAuth implicit flow
    // (#access_token=...) and SPA hash routes (#/reset/<token>).
    if (url.hash.length > 1) {
      const frag = url.hash.slice(1);
      if (frag.startsWith('/')) {
        let prev = '';
        url.hash = frag.split('/').map((part) => {
          if (!part) return part;
          let decoded = part;
          try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
          const secret = isSecretPathSegment(decoded, prev);
          prev = decoded;
          return secret ? '__b0ss_secret__' : part;
        }).join('/');
      } else if (frag.includes('=')) {
        const params = new URLSearchParams(frag);
        for (const key of [...params.keys()]) {
          if (SENSITIVE_QUERY_RE.test(key)) params.set(key, '__b0ss_secret__');
        }
        url.hash = params.toString();
      }
    }
    // Path segments carry credentials too (/reset/<token>): mask them in
    // the same pass so no caller can forget (Cycle 17).
    return redactSecrets(redactUrlPathSecrets(url.toString()));
  } catch {
    // Not a URL: still mask `?token=...` / `&api_key=...` shapes in text.
    return redactSecrets(text.replace(/([?&](?:api[_-]?key|access[_-]?token|auth|token|secret|password|session|key|sig|signature|code)=)[^&\s"']+/gi, '$1[redacted]'));
  }
}

/** One header map with credential values masked (set-cookie keeps name+attrs). */
export function redactHeadersForLog(headers = {}) {
  const out = {};
  const entries = headers instanceof Map
    ? [...headers.entries()]
    : Array.isArray(headers)
      ? headers.map((h) => (Array.isArray(h) ? h : [h?.name, h?.value]))
      : Object.entries(headers ?? {});
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName ?? '');
    if (!name) continue;
    if (/^set-cookie$/i.test(name)) {
      // Keep cookie name + flags (the agent reasons about Secure/HttpOnly),
      // never the value.
      out[name] = String(rawValue ?? '').split(/,(?=\s*[^;=,\s]+=)/).map((c) => {
        const [pair, ...attrs] = c.split(';');
        const eq = pair.indexOf('=');
        const cookieName = (eq === -1 ? pair : pair.slice(0, eq)).trim();
        return [cookieName ? `${cookieName}=[redacted]` : '[redacted]', ...attrs.map((a) => a.trim())].join('; ');
      }).join(', ');
    } else if (SENSITIVE_HEADER_RE.test(name)) {
      out[name] = '[redacted]';
    } else {
      out[name] = redactSecrets(String(rawValue ?? ''));
    }
  }
  return out;
}

function redactBodyString(text) {
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(redactForLog(JSON.parse(trimmed)));
    } catch { /* fall through to pattern redaction */ }
  }
  // Form-encoded / query-shaped bodies: mask sensitive field values.
  let out = text.replace(
    /((?:^|[&;\s"'])(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|session(?:id)?|otp|client[_-]?secret|credential)["']?\s*[:=]\s*["']?)[^&\s"',;}]+/gi,
    '$1[redacted]',
  );
  out = redactUrlString(out);
  return redactSecrets(out);
}

/**
 * Deep copy safe for logs and tool-result echoes: sensitive keys masked at
 * any depth, header maps masked, URL query secrets masked, JSON/form body
 * secrets masked, secret shapes masked in every string. Non-secret content
 * (the payload the agent sent, target data) is preserved.
 */
export function redactForLog(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value.trim())) return redactUrlString(value.trim());
    return redactBodyString(value);
  }
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: redactBodyString(value.message), code: value.code };
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  // Past the cap: replace, never return the raw subtree (a credential
  // buried deeper used to be logged verbatim); cycles collapse instead
  // of coming back still circular and crashing JSON.stringify.
  if (depth > 8) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1, seen));
    const out = {};
    // Browser fill/type steps (browser_open / record_reproduction): the
    // typed value may be a password/OTP/payload secret — never log it,
    // whatever the selector says.
    const isFillStep = ['fill', 'type'].includes(String(value.action ?? '').toLowerCase());
    for (const [k, v] of Object.entries(value)) {
      if (isFillStep && k === 'value' && typeof v === 'string') {
        out[k] = '[redacted]';
      } else if (/^headers$/i.test(k) && v && typeof v === 'object') {
        out[k] = redactHeadersForLog(v);
      } else if (SENSITIVE_KEY_RE.test(k) || SENSITIVE_HEADER_RE.test(k)) {
        out[k] = '[redacted]';
      } else if (typeof v === 'string' && /^(url|uri|target|href|location)$/i.test(k)) {
        out[k] = redactUrlString(v);
      } else if (typeof v === 'string' && /^(body|data|payload)$/i.test(k)) {
        out[k] = redactBodyString(v);
      } else {
        out[k] = redactForLog(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
