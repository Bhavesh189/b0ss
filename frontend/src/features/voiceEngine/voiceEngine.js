/*
  voiceEngine.js — the on-device voice models, loaded so they never get in the way.
  ---------------------------------------------------------------------------
  Listening: Silero VAD (@ricky0123/vad-web) cuts the user's turn, Whisper
  base (whisper.worker.js) writes it in the language spoken.
  Speaking:  Kokoro-82M (kokoro.worker.js) for English replies.

  Rules (Bhavesh, 2026-12-03 — "phone/PC hang nahi hona chahiye"):
    - the models run only inside Web Workers, never on the page's thread
    - deviceGate.js decides if this device may use them at all and when
      they may load (desktop: idle time after the site opens, only to fill
      the cache; phone with WebGPU: only once Call is pressed, on Wi-Fi)
    - a call never waits for them: it starts on the browser voice and the
      browser recogniser and switches over the moment a model is ready
    - after the call the workers are terminated (memory back to the device)
    - slow turns (over ~2 s, twice) or low memory -> back to the fallbacks

  Status for Settings → Voice & Avatar: subscribe(fn) / getStatus().
*/
import { gateDevice, memoryIsLow } from './deviceGate';

const VAD_ASSETS = `${import.meta.env?.BASE_URL ?? '/'}vad/`; // silero_vad_v5.onnx + worklet, self-hosted (public/vad)
// onnxruntime-web's WASM files, same version the app bundles (CDN, cached by the browser)
const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0-dev.20250409-89f8206ba4/dist/';

const initial = { listen: 'idle', speak: 'idle', progress: 0, reason: null, device: null };
let status = { ...initial };
const listeners = new Set();
const set = (patch) => {
  status = { ...status, ...patch };
  listeners.forEach((fn) => fn(status));
};

let gate = null;
let sttWorker = null;
let ttsWorker = null;
let sttReady = null; // Promise
let ttsReady = null;
let inCall = false;
let nextId = 1;
const pending = new Map();
const bytes = { stt: [0, 0], tts: [0, 0] };

function readDevice() {
  if (typeof navigator === 'undefined') return {};
  const c = navigator.connection ?? {};
  const ua = navigator.userAgentData;
  return {
    deviceMemory: navigator.deviceMemory,
    hardwareConcurrency: navigator.hardwareConcurrency,
    saveData: Boolean(c.saveData),
    effectiveType: c.effectiveType,
    connectionType: c.type,
    mobile: ua?.mobile ?? /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent),
    webgpu: 'gpu' in navigator,
    workers: typeof Worker !== 'undefined',
    wasm: typeof WebAssembly !== 'undefined',
  };
}

export function deviceGate() {
  gate = gate ?? gateDevice(readDevice());
  return gate;
}

function updateProgress() {
  const loaded = bytes.stt[0] + bytes.tts[0];
  const total = bytes.stt[1] + bytes.tts[1];
  set({ progress: total ? Math.min(99, Math.round((loaded / total) * 100)) : 0 });
}

function spawn(kind) {
  const worker =
    kind === 'stt'
      ? new Worker(new URL('./whisper.worker.js', import.meta.url), { type: 'module' })
      : new Worker(new URL('./kokoro.worker.js', import.meta.url), { type: 'module' });
  const field = kind === 'stt' ? 'listen' : 'speak';
  let resolveReady;
  let rejectReady;
  const ready = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {});
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      bytes[kind] = [data.loaded, data.total];
      updateProgress();
    } else if (data.type === 'ready') {
      set({ [field]: 'ready', device: data.device, [`${kind}LoadMs`]: data.ms });
      resolveReady();
    } else if (data.id && pending.has(data.id)) {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.type === 'error') p.reject(new Error(data.message));
      else p.resolve(data);
    } else if (data.type === 'error') {
      set({ [field]: 'error', reason: data.message });
      rejectReady(new Error(data.message));
    }
  };
  worker.onerror = (e) => {
    set({ [field]: 'error', reason: e.message || 'worker failed' });
    rejectReady(new Error(e.message || 'worker failed'));
  };
  set({ [field]: 'loading' });
  worker.postMessage({ type: 'load', device: deviceGate().device });
  return { worker, ready };
}

function ensure(kind) {
  if (kind === 'stt') {
    if (!sttWorker) ({ worker: sttWorker, ready: sttReady } = spawn('stt'));
    return sttReady;
  }
  if (!ttsWorker) ({ worker: ttsWorker, ready: ttsReady } = spawn('tts'));
  return ttsReady;
}

function unload() {
  sttWorker?.terminate();
  ttsWorker?.terminate();
  sttWorker = ttsWorker = sttReady = ttsReady = null;
  for (const p of pending.values()) p.reject(new Error('unloaded'));
  pending.clear();
  set({ listen: status.listen === 'error' ? 'error' : 'cached', speak: status.speak === 'error' ? 'error' : 'cached' });
}

/**
 * Called once when the app starts. Desktops fill the model cache in idle
 * time (then free the memory again); phones and metered connections wait for
 * a call. Nothing happens on devices the gate rules out.
 */
export function schedulePreload() {
  const g = deviceGate();
  if (!g.allowed) {
    set({ listen: 'off', speak: 'off', reason: g.reason });
    return;
  }
  if (g.preload !== 'idle') return;
  const idle = window.requestIdleCallback ?? ((fn) => setTimeout(fn, 4000));
  idle(
    () => {
      if (inCall || sttWorker) return;
      Promise.allSettled([ensure('stt'), ensure('tts')]).then(() => {
        if (!inCall) unload(); // the files stay cached; the memory goes back
      });
    },
    { timeout: 15000 },
  );
}

/** Call pressed: start loading (never awaited by the call itself). */
export function prepareForCall() {
  inCall = true;
  const g = deviceGate();
  if (!g.allowed) return false;
  ensure('stt').catch(() => {});
  ensure('tts').catch(() => {});
  return true;
}

/** Call ended: terminate the workers so the device gets its memory back. */
export function releaseAfterCall() {
  inCall = false;
  unload();
}

export const listenReady = () => status.listen === 'ready' && Boolean(sttWorker);
export const speakReady = () => status.speak === 'ready' && Boolean(ttsWorker);
export const lowMemory = () => (typeof performance !== 'undefined' ? memoryIsLow(performance.memory ?? {}) : false);

function ask(worker, message, transfer = []) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...message, id }, transfer);
  });
}

/** Whisper on the device. audio: Float32Array, 16 kHz mono. */
export function transcribeOnDevice(audio, { userLanguage } = {}) {
  if (!listenReady()) return Promise.reject(new Error('not_ready'));
  const copy = new Float32Array(audio);
  return ask(sttWorker, { type: 'transcribe', audio: copy, userLanguage }, [copy.buffer]);
}

/** Kokoro on the device -> { audio: Float32Array, sampleRate, ms }. */
export function synthesizeOnDevice(text, { voice } = {}) {
  if (!speakReady()) return Promise.reject(new Error('not_ready'));
  return ask(ttsWorker, { type: 'speak', text, voice });
}

/**
 * Silero VAD on the call's mic stream. Its tiny model (2.3 MB) runs per
 * 32 ms frame; the library is loaded only when a call uses it.
 * onSpeechEnd gets the whole utterance (Float32Array, 16 kHz).
 */
export async function startVad(stream, { onSpeechStart, onSpeechEnd, silenceMs = 1600 }) {
  const { MicVAD } = await import('@ricky0123/vad-web');
  const vad = await MicVAD.new({
    model: 'v5',
    baseAssetPath: VAD_ASSETS,
    onnxWASMBasePath: ORT_WASM,
    getStream: async () => stream,
    pauseStream: async () => {},
    resumeStream: async () => stream,
    positiveSpeechThreshold: 0.5,
    negativeSpeechThreshold: 0.35,
    redemptionMs: silenceMs, // a pause this long ends the turn; shorter pauses stay in it
    preSpeechPadMs: 300,
    minSpeechMs: 250,
    onSpeechStart,
    onSpeechEnd,
    onVADMisfire: () => {},
  });
  vad.start();
  return vad;
}

export const getStatus = () => status;
export function subscribe(fn) {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}
