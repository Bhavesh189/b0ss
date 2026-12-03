/*
  callDevice.js — what the browser lets a web call do with the phone/laptop.
  ---------------------------------------------------------------------------
  Bhavesh, 2026-12-03: "phone kaan pe ho to earpiece, door ho to speaker".
  A website can NOT pick the phone's earpiece and (in today's Chrome/Safari)
  can NOT read the proximity sensor, so nothing here pretends to. What the web
  does allow, and what this file provides:
    - Speaker on/off: B0SS's voice on or silent; remembered on this device
      (localStorage, per browser). Default on.
    - Audio output choice, only where the browser can actually switch
      (setSinkId on media/AudioContext, or selectAudioOutput) AND there is
      more than one output to pick (e.g. laptop speakers vs headphones).
    - Screen kept awake during a call (Screen Wake Lock API), released on end
      and re-taken when the tab comes back to the front.
    - Proximity: only if the browser really exposes a sensor (Generic Sensor
      `ProximitySensor`, or the old `deviceproximity`/`userproximity` events);
      then the call screen blacks out and ignores taps while it is near.
      Otherwise nothing happens.
  Every function takes its browser objects as arguments, so tests can pass fakes.
*/

const SPEAKER_KEY = 'b0ss.call.speaker';
const OUTPUT_KEY = 'b0ss.call.output';

/* ---- Speaker on/off, remembered per device -------------------------------- */

export function loadSpeakerOn(storage = safeStorage()) {
  try {
    return storage?.getItem(SPEAKER_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveSpeakerOn(on, storage = safeStorage()) {
  try {
    storage?.setItem(SPEAKER_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode: just not remembered */
  }
}

export function loadOutputId(storage = safeStorage()) {
  try {
    return storage?.getItem(OUTPUT_KEY) || null;
  } catch {
    return null;
  }
}

export function saveOutputId(id, storage = safeStorage()) {
  try {
    if (id) storage?.setItem(OUTPUT_KEY, id);
    else storage?.removeItem(OUTPUT_KEY);
  } catch {
    /* not remembered */
  }
}

function safeStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/* ---- Audio output ------------------------------------------------------------ */

/**
 * Can this browser send B0SS's voice to a chosen output?
 * Note: the browser's own speech voice (speechSynthesis) can never be routed;
 * only audio B0SS plays itself (Kokoro, server voices) follows the choice.
 */
export function outputSupport(win = typeof window !== 'undefined' ? window : {}) {
  const media = win.HTMLMediaElement?.prototype;
  const ctx = (win.AudioContext || win.webkitAudioContext)?.prototype;
  return {
    mediaSink: Boolean(media && 'setSinkId' in media),
    contextSink: Boolean(ctx && 'setSinkId' in ctx),
    picker: typeof win.navigator?.mediaDevices?.selectAudioOutput === 'function',
  };
}

/**
 * The outputs worth offering: real audio outputs with a name, "default" first.
 * Empty when there is nothing to choose between (one output, or no support).
 */
export function outputChoices(devices = [], support = {}) {
  if (!support.mediaSink && !support.contextSink) return [];
  const outs = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId);
  const named = outs.filter((d) => d.label);
  // Without labels (no permission yet) we can't tell them apart: offer nothing
  if (named.length < 2) return [];
  const isDefault = (d) => d.deviceId === 'default' || d.deviceId === 'communications';
  return [...named.filter(isDefault), ...named.filter((d) => !isDefault(d))]
    .filter((d, i, all) => all.findIndex((x) => x.deviceId === d.deviceId) === i)
    .map((d) => ({ id: d.deviceId, label: d.label }));
}

/* ---- Screen wake lock --------------------------------------------------------- */

/**
 * Keeps the screen on while a call is live. start() / stop(); re-takes the
 * lock when the tab becomes visible again (browsers drop it when hidden).
 * @returns {{ start: () => Promise<boolean>, stop: () => void, isSupported: boolean }}
 */
export function createWakeLock(nav = typeof navigator !== 'undefined' ? navigator : {}, doc = typeof document !== 'undefined' ? document : null) {
  const isSupported = Boolean(nav?.wakeLock?.request);
  let sentinel = null;
  let wanted = false;

  async function take() {
    if (!isSupported || !wanted || sentinel) return Boolean(sentinel);
    try {
      sentinel = await nav.wakeLock.request('screen');
      sentinel.addEventListener?.('release', () => {
        sentinel = null;
      });
      if (!wanted) release();
      return Boolean(sentinel);
    } catch {
      sentinel = null; // battery saver, not visible, or not allowed
      return false;
    }
  }
  function release() {
    const s = sentinel;
    sentinel = null;
    s?.release?.().catch?.(() => {});
  }
  const onVisible = () => doc?.visibilityState === 'visible' && take();

  return {
    isSupported,
    start() {
      wanted = true;
      doc?.addEventListener?.('visibilitychange', onVisible);
      return take();
    },
    stop() {
      wanted = false;
      doc?.removeEventListener?.('visibilitychange', onVisible);
      release();
    },
  };
}

/* ---- Proximity (progressive enhancement only) ---------------------------------- */

/** Which proximity source this browser really has, if any. */
export function proximitySupport(win = typeof window !== 'undefined' ? window : {}) {
  if (typeof win.ProximitySensor === 'function') return 'sensor';
  if ('ondeviceproximity' in win || 'onuserproximity' in win) return 'events';
  return null;
}

/** Is the phone at the ear? From a sensor reading or an old proximity event. */
export function isNear(reading = {}) {
  if (typeof reading.near === 'boolean') return reading.near;
  const { distance, value, max } = reading;
  const d = typeof distance === 'number' ? distance : value;
  if (typeof d !== 'number') return false;
  return d < Math.min(typeof max === 'number' && max > 0 ? max : 5, 5); // centimetres
}

/**
 * Watches proximity where it exists; calls onChange(near). Returns stop().
 * Does nothing (and returns a no-op) when the browser has no such sensor.
 */
export function watchProximity(onChange, win = typeof window !== 'undefined' ? window : {}) {
  const kind = proximitySupport(win);
  let last = null;
  const emit = (near) => {
    if (near === last) return;
    last = near;
    onChange(near);
  };
  if (kind === 'sensor') {
    try {
      const sensor = new win.ProximitySensor({ frequency: 5 });
      const onReading = () => emit(isNear({ near: sensor.near, distance: sensor.distance, max: sensor.max }));
      sensor.addEventListener('reading', onReading);
      sensor.addEventListener('error', () => emit(false));
      sensor.start();
      return () => {
        sensor.removeEventListener('reading', onReading);
        sensor.stop();
        if (last) onChange(false);
      };
    } catch {
      return () => {};
    }
  }
  if (kind === 'events') {
    const onUser = (event) => emit(Boolean(event.near));
    const onDevice = (event) => emit(isNear({ value: event.value, max: event.max }));
    win.addEventListener('userproximity', onUser);
    win.addEventListener('deviceproximity', onDevice);
    return () => {
      win.removeEventListener('userproximity', onUser);
      win.removeEventListener('deviceproximity', onDevice);
      if (last) onChange(false);
    };
  }
  return () => {};
}
