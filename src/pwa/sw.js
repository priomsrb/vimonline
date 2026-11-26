// @ts-nocheck
// VimAnywhere service worker. Not bundled: scripts/vite-sw.mjs copies it to dist/sw.js at build
// time and fills in the __PLACEHOLDERS__ (file lists and cache versions).
//
// It does two jobs:
// 1. Offline: the app and Neovim (nvim.wasm/js/data, ~31 MB) are cached on install. Neovim gets its
//    own cache, keyed by its files' hash, so app updates don't download it again.
// 2. Cross-origin isolation: Neovim needs SharedArrayBuffer, which needs the page served with
//    COOP/COEP headers. Responses served from here get them added, so VimAnywhere also works on
//    static hosts that can't set headers (after one reload; see src/pwa/pwa.ts).
//
// Only same-origin GETs are handled. Plugin downloads (GitHub, jsDelivr) go straight to the network.

const APP_FILES = __APP_FILES__;
const NVIM_FILES = __NVIM_FILES__;
const APP_CACHE = 'vimanywhere-app-__APP_VERSION__';
const NVIM_CACHE = 'vimanywhere-nvim-__NVIM_VERSION__';
const BASE = new URL('./', self.location.href).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const app = await caches.open(APP_CACHE);
    await app.addAll(APP_FILES.map((f) => BASE + f));
    // Neovim's files are big: only fetch what this cache doesn't have yet.
    const nvim = await caches.open(NVIM_CACHE);
    for (const f of NVIM_FILES) {
      if (!(await nvim.match(BASE + f))) await nvim.add(BASE + f);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('vimanywhere-') && name !== APP_CACHE && name !== NVIM_CACHE) {
        await caches.delete(name);
      }
    }
    // Take over the page that registered us, so its reload is isolated (see pwa.ts).
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(respond(req, url));
});

async function cached(path) {
  for (const name of [APP_CACHE, NVIM_CACHE]) {
    const hit = await (await caches.open(name)).match(BASE + path);
    if (hit) return hit;
  }
  return undefined;
}

async function respond(req, url) {
  if (req.mode === 'navigate') {
    // Network first, so a new deploy shows up on the next load; the cached page when offline.
    try {
      return isolate(await fetch(req));
    } catch (e) {
      const page = await cached('index.html');
      if (page) return isolate(page);
      throw e;
    }
  }
  const path = url.href.startsWith(BASE) ? url.pathname.slice(new URL(BASE).pathname.length) : '';
  const hit = path && (await cached(path));
  return isolate(hit || (await fetch(req)));
}

/** Add the cross-origin isolation headers the host may not send. */
function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque' || res.type === 'opaqueredirect') return res;
  if (res.headers.get('cross-origin-embedder-policy') && res.headers.get('cross-origin-opener-policy')) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
