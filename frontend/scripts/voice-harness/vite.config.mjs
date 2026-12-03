import { defineConfig } from 'vite';
export default defineConfig({ root: new URL('.', import.meta.url).pathname, build: { outDir: process.env.HARNESS_OUT ?? new URL('../../dist-voice-harness', import.meta.url).pathname, emptyOutDir: false }, worker: { format: 'es' } });
