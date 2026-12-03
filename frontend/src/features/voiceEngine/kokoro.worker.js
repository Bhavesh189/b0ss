/*
  kokoro.worker.js — on-device speaking (Web Worker only, never the page).
  ---------------------------------------------------------------------------
  Kokoro-82M (Apache-2.0) through kokoro-js, 8-bit build. kokoro-js only has
  English voices (its Hindi voices are not wired up in the JS build), so the
  call uses it for English replies; Hindi and Hinglish replies keep the best
  browser voice (Edge "Madhur Online (Natural)" where available).

    in : { type: 'load', device: 'webgpu'|'wasm' }
         { type: 'speak', id, text, voice? }
    out: { type: 'progress', loaded, total }
         { type: 'ready', device, ms }
         { type: 'audio', id, audio: Float32Array, sampleRate, ms }
         { type: 'error', id?, message }
*/
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const DEFAULT_VOICE = 'am_michael'; // calm male US voice

let tts = null;
let loading = null;

async function load(device) {
  const started = performance.now();
  const files = new Map();
  const progress_callback = (p) => {
    if (p.status !== 'progress' || !p.file) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    self.postMessage({ type: 'progress', loaded, total });
  };
  // q8 runs on the CPU (WASM) everywhere; it is the small, safe build
  tts = await KokoroTTS.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback });
  await tts.generate('Hi.', { voice: DEFAULT_VOICE }); // warm-up (also caches the voice file)
  self.postMessage({ type: 'ready', device: 'wasm', requested: device, ms: Math.round(performance.now() - started) });
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      // Optional mirror for the model files (self-hosting later; the headless test uses it)
      if (data.modelHost) env.remoteHost = data.modelHost;
      if (data.wasmPaths) env.backends.onnx.wasm.wasmPaths = data.wasmPaths;
      loading = loading ?? load(data.device);
      await loading;
    } else if (data.type === 'speak') {
      await loading;
      const started = performance.now();
      const out = await tts.generate(String(data.text ?? ''), { voice: data.voice || DEFAULT_VOICE, speed: 1 });
      const audio = out.audio;
      self.postMessage({ type: 'audio', id: data.id, audio, sampleRate: out.sampling_rate, ms: Math.round(performance.now() - started) }, [audio.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: data.id, message: String(err?.message ?? err) });
  }
};
