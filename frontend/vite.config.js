import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// VITE_BASE lets the same code run at the site root locally
// and under /<repo-name>/ on GitHub Pages.
export default defineConfig({
  base: process.env.VITE_BASE || '/',
  plugins: [react()],
  build: {
    // The 3D avatar chunk is lazy and expected to be large; everything else stays well under this
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        // React rarely changes between releases: a separate chunk stays cached across deploys
        manualChunks: { react: ['react', 'react-dom', 'react-dom/client', 'react-router-dom'] },
      },
    },
  },
  // Sent with issue reports so bugs can be matched to a release
  define: { __APP_VERSION__: JSON.stringify(version) },
  server: {
    port: 5173,
  },
});
