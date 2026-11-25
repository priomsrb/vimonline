import { defineConfig } from 'vite';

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
});
