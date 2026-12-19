/*
  URLs that come from the API (OAuth redirects, checkout pages, signed
  downloads, space links) are followed only if they are https, or on our own
  origin. This blocks `javascript:` / `data:` URLs if a response is ever
  tampered with. Returns the normalised URL, or null when it is not safe.
*/
export function safeUrl(value, base = globalThis.location?.href) {
  if (!value || typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    // Embedded credentials are never legitimate in a link we render or
    // follow; they only serve to disguise the real host.
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url.href;
    if (base && url.origin === new URL(base).origin) return url.href;
  } catch {
    // not a URL at all
  }
  return null;
}

// Navigate the current tab to an API-provided URL; throws if it is unsafe
export function goToSafeUrl(value) {
  const url = safeUrl(value);
  if (!url) throw Object.assign(new Error('Blocked an unsafe link.'), { code: 'unsafe_url' });
  window.location.assign(url);
}

/*
  User avatar <img src>: the value comes from the API (Google photo or a
  signed upload URL). Most endpoints sanitise it server-side, but not
  every list does, and a junk/tampered value must not load as-is in
  every screen that shows a user — a plain-http tracker pixel, a data:
  blob, or an object coerced to "[object Object]". https, same-origin,
  and loopback-http (local dev API) pass; anything else returns null
  and the caller shows the letter circle instead.
*/
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
export function safeAvatarUrl(value, base = globalThis.location?.href) {
  if (!value || typeof value !== 'string' || !value.trim() || value.length > 2048) return null;
  try {
    const url = new URL(value, base);
    if (url.username || url.password) return null;
    // http(s) only: a same-origin blob:/data: value from the API is
    // meaningless here and must not reach src.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.protocol === 'https:') return url.href;
    if (base && url.origin === new URL(base).origin) return url.href;
    if (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) return url.href;
  } catch {
    // not a URL at all
  }
  return null;
}

// Local part: no whitespace/controls or structural characters (@ , ; < >
// " ( ) [ ] : \) — the rest of RFC atext (& ? # / % + …) is allowed and
// percent-encoded below where it could act as mailto syntax. Domain: plain
// dotted hostname labels only.
const PLAIN_EMAIL =
  /^[^\s@,;<>\\"()[\]:\u0000-\u001f\u007f]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

// Percent-encode the local part, then restore the atext characters that
// are inert in a mailto path (+ $ = ` ^ { | }) so common addresses like
// user+tag@example.com stay exactly as written. & ? # / % stay encoded.
const encodeLocal = (local) =>
  encodeURIComponent(local).replace(/%(2B|24|3D|60|5E|7B|7C|7D)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/*
  Links inside chat markdown are model-written, and the model reads
  untrusted target pages while hunting — a page can try to get a disguised
  link repeated back to the user. So markdown links get their own gate:
  http(s) with a real host and no embedded credentials (the
  `https://hackwithai.xyz@evil.example` host-disguise trick), and mailto
  only as one plain address with no prefilled subject/body/cc/bcc headers.
  Plain http stays allowed: hunt targets and reports legitimately link to
  http sites, unlike API-provided links above. Returns the normalised URL,
  or null when it is not safe (caller renders the link text only).
*/
export function safeMarkdownUrl(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      if (!url.hostname || url.username || url.password) return null;
      return url.href;
    }
    if (url.protocol === 'mailto:') {
      if (url.search || url.hash) return null;
      // Decode, validate as one plain address, then rebuild with the local
      // part re-encoded: a percent-encoded ?subject=/&bcc= in the source
      // must stay inert data, never become live mailto syntax.
      const address = decodeURIComponent(url.pathname);
      if (!PLAIN_EMAIL.test(address)) return null;
      const [local, domain] = address.split('@');
      return `mailto:${encodeLocal(local)}@${domain}`;
    }
  } catch {
    // not a URL at all
  }
  return null;
}

/*
  Build a mailto reply link from an API-provided address (admin inbox).
  The address is interpolated into the href, so it must be exactly one
  plain address: a junk value carrying `?bcc=…&body=…` or a comma list
  would prefill headers / add recipients in the admin's mail client and
  swallow the real subject. Returns null for anything else (caller hides
  the reply link; the address itself is still shown as text). The subject
  is user-written too, so CR/LF and other controls are stripped before
  encoding — they can never become extra headers.
*/
export function safeMailtoUrl(email, subject) {
  if (!email || typeof email !== 'string' || !PLAIN_EMAIL.test(email)) return null;
  const [local, domain] = email.split('@');
  const href = `mailto:${encodeLocal(local)}@${domain}`;
  if (!subject || typeof subject !== 'string') return href;
  const clean = subject.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean ? `${href}?subject=${encodeURIComponent(clean)}` : href;
}

/*
  The UPI payment link is the one API-provided URL that is deliberately not
  https: it must be exactly a `upi://pay` intent carrying a payee address.
  Anything else (a tampered `javascript:` href, an https lookalike, a
  different UPI action) is refused, so neither the QR code nor the
  "Open UPI app" button can be pointed somewhere else. The dialog still
  shows the plain UPI ID for manual payment when this returns null.
*/
export function safeUpiUrl(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'upi:' || url.hostname !== 'pay') return null;
    if (url.username || url.password || url.port) return null;
    if (url.pathname && url.pathname !== '/') return null;
    const payee = url.searchParams.get('pa') ?? '';
    if (!/^[^\s@]+@[^\s@]+$/.test(payee)) return null;
    const amount = url.searchParams.get('am');
    if (amount !== null && (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)) return null;
    const currency = url.searchParams.get('cu');
    if (currency !== null && currency !== 'INR') return null;
    return url.href;
  } catch {
    return null;
  }
}
