/*
  whisper.worker.js — on-device listening (Web Worker only, never the page).
  ---------------------------------------------------------------------------
  Multilingual Whisper base (onnx-community/whisper-base) through
  transformers.js. Same idea as the open-source Handy app (VAD cuts the turn,
  Whisper writes it down in the language that was spoken); no Handy code is
  used.

    in : { type: 'load', device: 'webgpu'|'wasm' }
         { type: 'transcribe', id, audio: Float32Array (16 kHz mono), userLanguage }
    out: { type: 'progress', loaded, total }   download progress, bytes
         { type: 'ready', device, ms }
         { type: 'result', id, text, language, ms }
         { type: 'error', id?, message }

  task is always 'transcribe' (never 'translate'). transformers.js has no
  language detection of its own (it falls back to English, which is how Hindi
  ended up written in English), so the worker detects it first: one decoder
  step after <|startoftranscript|>, then the most likely language token.
*/
import { AutoProcessor, AutoTokenizer, WhisperForConditionalGeneration, Tensor, env } from '@huggingface/transformers';

const MODEL = 'onnx-community/whisper-base';
const SAMPLE_RATE = 16000;
const WINDOW_S = 28; // Whisper sees 30 s at most; longer turns go in pieces

env.allowLocalModels = false;
env.useBrowserCache = true; // Cache Storage: downloaded once, then offline

let model = null;
let processor = null;
let tokenizer = null;
let langIds = null; // [[code, tokenId]]
let loading = null;

function onProgress(files) {
  return (p) => {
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
}

async function load(device) {
  const started = performance.now();
  const files = new Map();
  const progress_callback = onProgress(files);
  const opts =
    device === 'webgpu'
      ? { dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' }, device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' } }
      : { dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, device: 'wasm' };
  let used = device;
  try {
    model = await WhisperForConditionalGeneration.from_pretrained(MODEL, { ...opts, progress_callback });
  } catch (err) {
    if (device !== 'webgpu') throw err;
    used = 'wasm'; // WebGPU failed on this GPU/driver: the small CPU build instead
    model = await WhisperForConditionalGeneration.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback });
  }
  [processor, tokenizer] = await Promise.all([AutoProcessor.from_pretrained(MODEL), AutoTokenizer.from_pretrained(MODEL)]);
  langIds = Object.entries(model.generation_config.lang_to_id ?? {}).map(([tok, tid]) => [tok.replace(/^<\|(.+)\|>$/, '$1'), tid]);
  // Warm-up on a short silence so the first real turn is not the slow one
  await transcribeWindow(new Float32Array(SAMPLE_RATE), 'en');
  self.postMessage({ type: 'ready', device: used, ms: Math.round(performance.now() - started) });
}

async function encode(audio) {
  const { input_features } = await processor(audio);
  const inputs = await model._prepare_encoder_decoder_kwargs_for_generation({
    inputs_tensor: input_features,
    model_inputs: { input_features },
    model_input_name: 'input_features',
    generation_config: model.generation_config,
  });
  return { input_features, encoder_outputs: inputs.encoder_outputs };
}

/** Most likely spoken language from one decoder step. */
async function detectLanguage(encoded) {
  const sot = model.generation_config.decoder_start_token_id;
  const decoder_input_ids = new Tensor('int64', BigInt64Array.from([BigInt(sot)]), [1, 1]);
  const out = await model.forward({ encoder_outputs: encoded.encoder_outputs, decoder_input_ids });
  const logits = out.logits.data;
  const offset = logits.length - out.logits.dims.at(-1); // last position
  let best = 'en';
  let bestScore = -Infinity;
  for (const [code, tid] of langIds) {
    const score = logits[offset + tid];
    if (score > bestScore) {
      bestScore = score;
      best = code;
    }
  }
  return best;
}

async function transcribeWindow(audio, language) {
  const encoded = await encode(audio);
  const lang = language ?? (await detectLanguage(encoded));
  const ids = await model.generate({
    input_features: encoded.input_features,
    encoder_outputs: encoded.encoder_outputs,
    language: lang,
    task: 'transcribe',
    max_new_tokens: 220,
  });
  const text = tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] ?? '';
  return { text: text.trim(), language: lang };
}

async function transcribe(audio, userLanguage) {
  const parts = [];
  let language = null;
  const step = WINDOW_S * SAMPLE_RATE;
  for (let i = 0; i < audio.length; i += step) {
    const piece = audio.subarray(i, Math.min(audio.length, i + step));
    if (piece.length < SAMPLE_RATE * 0.3) break;
    const out = await transcribeWindow(piece, language);
    if (!language) {
      language = out.language;
      // Hindi speakers: Whisper often thinks Hindi is Urdu and writes Urdu script
      if (language === 'ur' && /^(hi|hinglish)$/.test(String(userLanguage ?? ''))) {
        language = 'hi';
        parts.push((await transcribeWindow(piece, 'hi')).text);
        continue;
      }
    }
    parts.push(out.text);
  }
  return { text: parts.join(' ').replace(/\s+/g, ' ').trim(), language };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      // Optional mirror for the model files (self-hosting later; the headless test uses it)
      if (data.modelHost) env.remoteHost = data.modelHost;
      if (data.wasmPaths) env.backends.onnx.wasm.wasmPaths = data.wasmPaths;
      loading = loading ?? load(data.device);
      await loading;
    } else if (data.type === 'transcribe') {
      await loading;
      const started = performance.now();
      const out = await transcribe(data.audio, data.userLanguage);
      self.postMessage({ type: 'result', id: data.id, ...out, ms: Math.round(performance.now() - started) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: data.id, message: String(err?.message ?? err) });
  }
};
