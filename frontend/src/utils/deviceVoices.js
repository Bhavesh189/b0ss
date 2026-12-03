/*
  Pure helpers for reporting this browser's speech voices to the server
  (hooks/useReportDeviceVoices.js). Kept free of React so tests can import them.
*/

// The server keeps at most this many voices per device (it rejects more)
export const MAX_REPORTED_VOICES = 60;

/*
  Picks which voices to report when a device has more than the cap:
  English and Hindi voices first (the languages B0SS speaks), then the rest,
  each group in the browser's own order.
*/
export function pickReportedVoices(voices, max = MAX_REPORTED_VOICES) {
  const shaped = voices.map((voice) => ({
    name: String(voice.name ?? '').slice(0, 120),
    lang: String(voice.lang ?? '').slice(0, 20),
    voiceURI: String(voice.voiceURI || voice.name || '').slice(0, 300),
    localService: Boolean(voice.localService),
    default: Boolean(voice.default),
  }));
  const usable = shaped.filter((voice) => voice.name && voice.voiceURI);
  const preferred = usable.filter((voice) => /^(en|hi)/i.test(voice.lang));
  const others = usable.filter((voice) => !/^(en|hi)/i.test(voice.lang));
  return [...preferred, ...others].slice(0, max);
}

/** A short, non-identifying device label like "Chrome on Android". */
export function deviceLabel(userAgent = '') {
  const ua = String(userAgent);
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
