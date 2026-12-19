/**
 * Retry-After header parsing (RFC 9110: delay-seconds or HTTP-date).
 *
 * Shared by the hunt noise governor (brakes) and Armory's platform
 * client. A target/platform header is untrusted input: junk yields
 * null (caller picks its default), and any real value is capped so a
 * hostile or broken header can never park a worker — or be relayed to
 * our own client — for longer than the ceiling.
 */

/** Absolute Retry-After ceiling (30 min): headers never park longer. */
export const RETRY_AFTER_CAP_MS = 1800000;

/** Parse a Retry-After header (seconds or HTTP date) to ms, or null. */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  // A plain number is delay-seconds, full stop: "-5" must not fall
  // through to Date.parse (which reads it as a year) and "1e3" is not
  // a header a server meant. Negative means junk, not "retry now".
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(text)) {
    const seconds = Number(text);
    return seconds < 0 ? null : Math.min(RETRY_AFTER_CAP_MS, Math.round(seconds * 1000));
  }
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.min(RETRY_AFTER_CAP_MS, Math.max(0, date - now));
}
