import { defineConfig } from 'vite';
// @ts-expect-error plain JS build helper without type declarations
import { serviceWorker } from './scripts/vite-sw.mjs';

// SharedArrayBuffer (needed by the Neovim wasm build's threads and stdin ring buffer)
// is only available when the page is cross-origin isolated.
const crossOriginIsolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: crossOriginIsolation, port: 5173, strictPort: true },
  preview: { headers: crossOriginIsolation, port: 4173, strictPort: true },
  build: { target: 'es2022' },
  plugins: [serviceWorker({ source: 'src/pwa/sw.js' })],
});
