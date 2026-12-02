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
];

const PATTERNS = [
  /\b(sk|pk|rk)[-_](live|test|proj)?[-_]?[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Stripe style
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google API keys
  /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, // GitHub tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWTs
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b((?:api[_-]?key|access[_-]?token|secret|password|token|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi,
  /(mongodb(?:\+srv)?:\/\/[^:\s/]+:)[^@\s]+@/gi,
];

function exactSecrets() {
  return SECRET_ENV_KEYS.map((k) => process.env[k]).filter((v) => typeof v === 'string' && v.length >= 8);
}

/** Returns the text with secrets masked as [redacted]. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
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

/** Deep copy of a value with every string redacted (objects/arrays up to depth 6). */
export function redactDeep(value, depth = 0) {
  if (typeof value === 'string') return redactSecrets(value);
  if (!value || typeof value !== 'object' || depth > 6) return value;
  if (value instanceof Error) return { name: value.name, message: redactSecrets(value.message), code: value.code };
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1);
  return out;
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
  const walk = (v, d) => {
    if (typeof v === 'string') return mask(v);
    if (!v || typeof v !== 'object' || d > 8) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, d + 1));
    if (v instanceof Date || Buffer.isBuffer(v)) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x, d + 1);
    return out;
  };
  return walk(value, depth);
}
