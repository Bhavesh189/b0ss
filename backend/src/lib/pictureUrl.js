/**
 * Google profile photos are shown straight from Google (no proxy). Only
 * https URLs on Google's photo hosts are accepted, so a crafted value can
 * never become a javascript:/data: URL or point the browser somewhere else.
 */
export function safePictureUrl(value) {
  if (typeof value !== 'string' || value.length > 1000) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /(^|\.)(googleusercontent\.com|ggpht\.com|google\.com)$/i.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

