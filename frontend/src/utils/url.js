/*
  URLs that come from the API (OAuth redirects, checkout pages, signed
  downloads, space links) are followed only if they are https, or on our own
  origin. This blocks `javascript:` / `data:` URLs if a response is ever
  tampered with. Returns the normalised URL, or null when it is not safe.
*/
export function safeUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol === 'https:' || url.origin === window.location.origin) return url.href;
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
