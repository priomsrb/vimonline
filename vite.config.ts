import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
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

// Vite sends server.headers on 200s only: a 304 for a public/ file (nvim-worker.js after a reload)
// comes back without them, and Safari then refuses to start the worker under COEP. Setting them
// before any handler runs puts them on every response, 304s included.
const isolationOn304: Plugin = {
  name: 'vimonline-isolation-headers',
  configureServer(server) {
    server.middlewares.use((_req, res, next) => {
      for (const [k, v] of Object.entries(crossOriginIsolation)) res.setHeader(k, v);
      next();
    });
  },
  configurePreviewServer(server) {
    server.middlewares.use((_req, res, next) => {
      for (const [k, v] of Object.entries(crossOriginIsolation)) res.setHeader(k, v);
      next();
    });
  },
};

// The about page's text (src/about/content.html) goes into index.html and about.html in place of the
// <!--vimonline:about--> marker, inside <div id="about">, so search engines and link previews see it without
// running JavaScript. about.ts shows it (and the editor removes it, start.ts).
const ABOUT_CONTENT = 'src/about/content.html';
const aboutHtml: Plugin = {
  name: 'vimonline-about-html',
  transformIndexHtml(html) {
    if (!html.includes('<!--vimonline:about-->')) return html;
    const content = readFileSync(ABOUT_CONTENT, 'utf8');
    return html.replace('<!--vimonline:about-->', () => `<div id="about">\n${content}</div>`);
  },
  handleHotUpdate({ file, server }) {
    if (file.endsWith(ABOUT_CONTENT)) server.ws.send({ type: 'full-reload' });
  },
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
    // about.html is served at /about (Vite, Cloudflare and GitHub Pages all map /about to about.html).
    build: { target: 'es2022', rollupOptions: { input: { main: 'index.html', about: 'about.html' } } },
    plugins: [isolationOn304, aboutHtml,serviceWorker({ source: 'src/pwa/sw.js' }), localRefsWorker(), stockNvim(), ...(lan ? [basicSsl()] : [])],
  };
});
