// @ts-nocheck
// VimAnywhere service worker. Not bundled: scripts/vite-sw.mjs copies it to dist/sw.js at build
// time and fills in the __PLACEHOLDERS__ (file lists and cache versions).
//
// It does two jobs:
// 1. Offline: the app and Neovim's startup files (~3.5 MB) are cached on install. Neovim gets its
//    own cache, keyed by its files' hash, so app updates don't download it again. Neovim's other
//    runtime files (nvim/lazy/, ~6 MB in ~2000 files) are cached when Neovim first reads one, and
//    the page asks for the rest to be fetched in the background once it's running ('warm' message).
// 2. Cross-origin isolation: Neovim needs SharedArrayBuffer, which needs the page served with
//    COOP/COEP headers. Responses served from here get them added, so VimAnywhere also works on
//    static hosts that can't set headers (after one reload; see src/pwa/pwa.ts).
//
// Only same-origin GETs are handled, plus one file: the Nerd Font symbols font (src/ui/symbols-font.ts)
// from jsDelivr, kept in its own cache so icons work offline too. Plugin downloads (GitHub,
// jsDelivr) go straight to the network.

const SYMBOLS_FONT_URL = __SYMBOLS_FONT_URL__;
// Versioned by its URL (a new font version is a new URL, and a new cache).
const FONT_CACHE = 'vimanywhere-font-' + SYMBOLS_FONT_URL.split('@')[1].split('/')[0];
const APP_FILES = __APP_FILES__;
const NVIM_FILES = __NVIM_FILES__;
const NVIM_LAZY_FILES = __NVIM_LAZY_FILES__;
const NVIM_LAZY = new Set(NVIM_LAZY_FILES);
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
    // The icon font comes from another site: if it can't be reached now, the app still installs,
    // and the font is kept the first time the page loads it (cachedFont).
    await cachedFont().catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('vimanywhere-') && name !== APP_CACHE && name !== NVIM_CACHE && name !== FONT_CACHE) {
        await caches.delete(name);
      }
    }
    // Take over the page that registered us, so its reload is isolated (see pwa.ts).
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'warm') event.waitUntil(warm(event.source));
});

let warming = null;

/**
 * Fetch the lazy runtime files this cache doesn't have yet, a few at a time, telling the page that
 * asked how far along it is ('warm-progress', shown in its corner indicator).
 */
function warm(client) {
  warming ??= (async () => {
    const nvim = await caches.open(NVIM_CACHE);
    const have = new Set((await nvim.keys()).map((r) => r.url));
    const todo = NVIM_LAZY_FILES.map((f) => BASE + f).filter((u) => !have.has(u));
    const total = todo.length;
    if (!total) return;
    let done = 0;
    let lastReport = 0;
    const report = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReport < 250) return;
      lastReport = now;
      client?.postMessage({ type: 'warm-progress', done, total });
    };
    report(true);
    const next = async () => {
      for (let url = todo.pop(); url; url = todo.pop()) {
        try {
          const res = await fetch(url);
          if (!isFile(res)) return; // the deploy changed: try again on the next load
          await nvim.put(url, res);
        } catch {
          return; // offline: try again on the next load
        }
        done++;
        report();
      }
    };
    await Promise.all(Array.from({ length: 6 }, next));
    done = total; // finished, or given up until the next load: either way the indicator goes away
    report(true);
  })().finally(() => { warming = null; });
  return warming;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.url === SYMBOLS_FONT_URL) {
    event.respondWith(cachedFont());
    return;
  }
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(respond(req, url));
});

/**
 * The icon font: from its cache, or fetched (CORS, as FontFace asks for it) and kept. The response
 * is jsDelivr's own, with its Cross-Origin-Resource-Policy: cross-origin, which the page's COEP needs.
 */
async function cachedFont() {
  const cache = await caches.open(FONT_CACHE);
  const hit = await cache.match(SYMBOLS_FONT_URL);
  if (hit) return hit;
  const res = await fetch(SYMBOLS_FONT_URL, { mode: 'cors', credentials: 'omit' });
  if (res.ok) await cache.put(SYMBOLS_FONT_URL, res.clone());
  return res;
}

async function cached(path) {
  for (const name of [APP_CACHE, NVIM_CACHE]) {
    const hit = await (await caches.open(name)).match(BASE + path);
    if (hit) return hit;
  }
  return undefined;
}

async function respond(req, url) {
  const path = url.href.startsWith(BASE) ? url.pathname.slice(new URL(BASE).pathname.length) : '';
  if (req.mode === 'navigate') {
    // The app's page comes from the cache, so a reload never waits for the network, however slow
    // it is. A new deploy still gets here: it comes with a new sw.js (which names every file's hash),
    // the browser checks for one on each navigation, and once it's installed the page offers a reload
    // (onAppUpdated in pwa.ts).
    // Every page is the app: /<owner>/<repo> tries a config from GitHub (src/storage/profile.ts).
    // Real files (the manifest, icons) opened directly still come as themselves.
    const page = !APP_FILES.includes(path) || path === 'index.html' ? await cached('index.html') : undefined;
    if (page) return isolate(page);
    try {
      return isolate(await fetch(req));
    } catch (e) {
      const fallback = await cached('index.html');
      if (fallback) return isolate(fallback);
      throw e;
    }
  }
  const hit = path && (await cached(path));
  if (hit) return isolate(hit);
  const res = await fetch(req);
  if (NVIM_LAZY.has(path) && isFile(res)) {
    const copy = res.clone();
    caches.open(NVIM_CACHE).then((c) => c.put(BASE + path, copy)).catch(() => {});
  }
  return isolate(res);
}

/** A real file, not an error or a single-page-app host's index.html fallback. */
function isFile(res) {
  return res.ok && !(res.headers.get('content-type') || '').includes('text/html');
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
