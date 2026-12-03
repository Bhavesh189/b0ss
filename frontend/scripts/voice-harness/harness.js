// Headless check: the on-device models load in Web Workers while the page
// stays responsive (no main-thread long tasks over 50 ms). Not shipped.
const longTasks = [];
new PerformanceObserver((list) => list.getEntries().forEach((e) => longTasks.push(Math.round(e.duration)))).observe({ type: 'longtask', buffered: true });
// a UI heartbeat: how late does a 50 ms timer fire while loading?
let maxLag = 0;
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  maxLag = Math.max(maxLag, now - last - 50);
  last = now;
}, 50);

const params = new URLSearchParams(location.search);
const kind = params.get('model');
const t0 = performance.now();
const worker = kind === 'stt'
  ? new Worker(new URL('../../src/features/voiceEngine/whisper.worker.js', import.meta.url), { type: 'module' })
  : new Worker(new URL('../../src/features/voiceEngine/kokoro.worker.js', import.meta.url), { type: 'module' });
window.result = { status: 'loading', progress: null };
worker.onmessage = async ({ data }) => {
  if (data.type === 'progress') window.result.progress = [data.loaded, data.total];
  else if (data.type === 'ready') {
    window.result = { ...window.result, status: 'ready', loadMs: Math.round(performance.now() - t0), workerMs: data.ms, device: data.device };
    if (kind === 'stt') {
      const audio = new Float32Array(await (await fetch('/sample.f32')).arrayBuffer());
      worker.postMessage({ type: 'transcribe', id: 1, audio, userLanguage: 'hinglish' });
    } else worker.postMessage({ type: 'speak', id: 1, text: 'Hello Bhavesh. I found two possible bugs on the test site, and the report is in the chat.' });
  } else if (data.type === 'result') window.result = { ...window.result, status: 'done', text: data.text, language: data.language, runMs: data.ms };
  else if (data.type === 'audio') {
    window.result = { ...window.result, status: 'done', samples: data.audio.length, sampleRate: data.sampleRate, runMs: data.ms };
    window.audioOut = data.audio;
  } else if (data.type === 'error') window.result = { ...window.result, status: 'error', message: data.message };
};
worker.postMessage({ type: 'load', device: 'wasm', modelHost: location.origin + '/models/', wasmPaths: location.origin + '/' });
window.perf = () => ({ longTasks, maxLag: Math.round(maxLag) });
