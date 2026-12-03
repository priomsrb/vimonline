import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
// @ts-expect-error plain JS build helper without type declarations
import { serviceWorker } from './scripts/vite-sw.mjs';
import { localRefsWorker } from './scripts/vite-refs.ts';
import { stockNvim } from './scripts/vite-stock-nvim.ts';

// SharedArrayBuffer (needed by the Neovim wasm build's threads and stdin ring buffer)
// is only available when the page is cross-origin isolated.
const crossOriginIsolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

// `npm run dev:lan` (mode 'lan'): reachable from other devices (a phone on the same Wi-Fi) over HTTPS with
// a self-signed certificate. Cross-origin isolation needs a secure context, and http://<LAN IP> isn't one.
export default defineConfig(({ mode }) => {
  const lan = mode === 'lan';
  return {
    server: lan
      ? { headers: crossOriginIsolation, port: 5174, strictPort: true, host: true }
      : { headers: crossOriginIsolation, port: 5173, strictPort: true },
    preview: { headers: crossOriginIsolation, port: 4173, strictPort: true },
    build: { target: 'es2022' },
    plugins: [serviceWorker({ source: 'src/pwa/sw.js' }), localRefsWorker(), stockNvim(), ...(lan ? [basicSsl()] : [])],
  };
});
