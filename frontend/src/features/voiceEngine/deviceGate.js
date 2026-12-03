/*
  deviceGate.js
  ---------------------------------------------------------------------------
  Decides whether this device may run the on-device voice models (Whisper
  for listening, Kokoro for speaking) and when they may load. Pure function,
  no browser APIs (unit-tested in test/voiceEngine.test.mjs); voiceEngine.js
  passes in what the browser reports.

  The models must never make a phone or PC hang (Bhavesh, 2026-12-03):
    - at least 4 GB of device memory and 4 CPU cores
    - never with Data Saver on, never on 2G/3G
    - phones/tablets only with WebGPU; there they load only when Call is
      pressed and only on Wi-Fi / unmetered connections
    - desktops warm the model cache in idle time after the site opens
  Anything else stays on the browser voice + browser recogniser.
*/

export const MIN_MEMORY_GB = 4;
export const MIN_CORES = 4;

/**
 * @param {{
 *   deviceMemory?: number, hardwareConcurrency?: number, saveData?: boolean,
 *   effectiveType?: string, connectionType?: string, mobile?: boolean,
 *   webgpu?: boolean, workers?: boolean, wasm?: boolean
 * }} d
 * @returns {{ allowed: boolean, preload: 'idle'|'on-call'|'never', device: 'webgpu'|'wasm', reason: string|null }}
 */
export function gateDevice(d = {}) {
  const no = (reason) => ({ allowed: false, preload: 'never', device: 'wasm', reason });
  if (d.workers === false || d.wasm === false) return no('unsupported');
  if (d.saveData) return no('save_data');
  if (/^(slow-2g|2g|3g)$/.test(String(d.effectiveType ?? ''))) return no('slow_network');
  // deviceMemory is rounded down and capped at 8 by browsers; unknown (Safari/Firefox) counts as enough only on desktop
  const memory = Number.isFinite(d.deviceMemory) ? d.deviceMemory : d.mobile ? 0 : MIN_MEMORY_GB;
  if (memory < MIN_MEMORY_GB) return no('low_memory');
  if ((Number(d.hardwareConcurrency) || 0) < MIN_CORES) return no('few_cores');
  const device = d.webgpu ? 'webgpu' : 'wasm';
  if (d.mobile) {
    if (!d.webgpu) return no('phone_without_webgpu');
    if (d.connectionType === 'cellular') return { allowed: false, preload: 'never', device, reason: 'mobile_data' };
    return { allowed: true, preload: 'on-call', device, reason: null };
  }
  return { allowed: true, preload: 'idle', device, reason: null };
}

/** True when the browser says the device is running low on memory for us. */
export function memoryIsLow({ usedJSHeapSize, jsHeapSizeLimit } = {}) {
  if (!usedJSHeapSize || !jsHeapSizeLimit) return false;
  return usedJSHeapSize / jsHeapSizeLimit > 0.85;
}

/*
  Per-call switch back to the fallbacks: one turn over `hardMs`, or two turns
  over `slowMs` (default 2 s), and the call stops using the model.
*/
export function createLatencyGuard({ slowMs = 2000, hardMs = 6000, maxSlow = 2 } = {}) {
  let slow = 0;
  let tripped = false;
  return {
    /**
     * @param {number} ms how long it took
     * @param {{ audioMs?: number }} [opts] for speech-to-text: how long the
     *   utterance was. A long sentence naturally takes longer to write down,
     *   so the limit grows with it (half its length, and its full length on
     *   the hard limit); otherwise two long turns in a row switched a call
     *   that was working fine over to the weaker fallback.
     */
    record(ms, { audioMs = 0 } = {}) {
      const extra = Math.max(0, Number(audioMs) || 0);
      if (ms > hardMs + extra) tripped = true;
      else if (ms > slowMs + extra * 0.5) slow += 1;
      if (slow >= maxSlow) tripped = true;
      return tripped;
    },
    trip() {
      tripped = true;
    },
    get tripped() {
      return tripped;
    },
  };
}

/** Whisper and Hindi script: Whisper often writes Hindi in Urdu script; for Hindi/Hinglish users that is Hindi. */
export function preferHindiOverUrdu(detected, userLanguage) {
  if (detected === 'ur' && /^(hi|hinglish)$/.test(String(userLanguage ?? ''))) return 'hi';
  return detected;
}
