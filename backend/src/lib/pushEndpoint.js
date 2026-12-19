/**
 * Which Web Push endpoints B0SS will POST to.
 *
 * A push subscription endpoint is a URL the server later sends a
 * VAPID-signed request to, so accepting any https URL would let a
 * signed-in user aim those requests at an arbitrary host (an internal
 * service, a third party) whenever a call rings. Real subscriptions
 * only ever point at the browser vendor's push service, so the host
 * must be one of those — exact hosts, plus the two vendor suffixes
 * whose subdomains are per-region/per-device. Embedded credentials
 * and non-standard ports are refused too.
 */
const EXACT_HOSTS = new Set([
  'fcm.googleapis.com', // Chrome / Chromium / Brave / Opera / Samsung
  'updates.push.services.mozilla.com', // Firefox
  'web.push.apple.com', // Safari
]);
const HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  '.notify.windows.com', // Edge (WNS)
];

export function isAllowedPushEndpoint(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint ?? ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return EXACT_HOSTS.has(host) || HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
