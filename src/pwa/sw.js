// @ts-nocheck
// Vim Online service worker. Not bundled: scripts/vite-sw.mjs copies it to dist/sw.js at build
// time and fills in the __PLACEHOLDERS__ (file lists and cache versions).
//
// It does two jobs:
// 1. Offline: the app and Neovim's startup files (~3.5 MB) are cached on install. Neovim gets its
//    own cache, keyed by its files' hash, so app updates don't download it again. Neovim's other
//    runtime files (nvim/lazy/, ~6 MB in ~2000 files) are cached when Neovim first reads one, and
//    the page asks for the rest to be fetched in the background once it's running ('warm' message):
//    one download of nvim/lazy.pack, all of them together, split back into one cache entry per file.
// 2. Cross-origin isolation: Neovim needs SharedArrayBuffer, which needs the page served with
//    COOP/COEP headers. Responses served from here get them added, so Vim Online also works on
//    static hosts that can't set headers (after one reload; see src/pwa/pwa.ts).
//
// Only same-origin GETs are handled, plus one file: the Nerd Font symbols font (src/ui/symbols-font.ts)
// from jsDelivr, kept in its own cache so icons work offline too. Plugin downloads (GitHub,
// jsDelivr) go straight to the network.

const SYMBOLS_FONT_URL = __SYMBOLS_FONT_URL__;
// Versioned by its URL (a new font version is a new URL, and a new cache).
const FONT_CACHE = 'vimonline-font-' + SYMBOLS_FONT_URL.split('@')[1].split('/')[0];
const APP_FILES = __APP_FILES__;
// Files for crawlers and link previews (robots.txt, sitemap.xml, social.png): never cached, and opened
// directly they come from the network as themselves, not as the app.
const NETWORK_FILES = __NETWORK_FILES__;
const NVIM_FILES = __NVIM_FILES__;
const NVIM_LAZY_FILES = __NVIM_LAZY_FILES__;
const NVIM_LAZY = new Set(NVIM_LAZY_FILES);
const NVIM_LAZY_PACK = __NVIM_LAZY_PACK__;
const NVIM_LAZY_PACK_SHA256 = __NVIM_LAZY_PACK_SHA256__;
const NVIM_LAZY_PACK_SIZE = __NVIM_LAZY_PACK_SIZE__;
const APP_CACHE = 'vimonline-app-__APP_VERSION__';
const NVIM_CACHE = 'vimonline-nvim-__NVIM_VERSION__';
const BASE = new URL('./', self.location.href).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const app = await caches.open(APP_CACHE);
    await Promise.all(APP_FILES.map((f) => store(app, BASE + f)));
    // Neovim's files are big: only fetch what this cache doesn't have yet.
    const nvim = await caches.open(NVIM_CACHE);
    for (const f of NVIM_FILES) {
      if (!(await nvim.match(BASE + f))) await store(nvim, BASE + f);
    }
    // The icon font comes from another site: if it can't be reached now, the app still installs,
    // and the font is kept the first time the page loads it (cachedFont).
    await cachedFont().catch(() => {});
    await self.skipWaiting();
  })());
});

/**
 * cache.add(), except that a redirected response is kept as a plain one. Hosts that tidy URLs redirect
 * /index.html to / (Cloudflare does), and a browser refuses a redirected response for a page load, so
 * serving that cached index.html would fail every reload.
 */
async function store(cache, url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const plain = res.redirected
    ? new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers })
    : res;
  await cache.put(url, plain);
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('vimonline-') && name !== APP_CACHE && name !== NVIM_CACHE && name !== FONT_CACHE) {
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
 * Cache the lazy runtime files this cache doesn't have yet, from one download of lazy.pack (see
 * scripts/setup-nvim.mjs), telling the page that asked how far along it is ('warm-progress', shown in
 * its corner indicator). If anything goes wrong (offline, or a new deploy changed the pack), nothing
 * is lost: the files already cached stay, and the next load tries again.
 */
function warm(client) {
  warming ??= (async () => {
    const nvim = await caches.open(NVIM_CACHE);
    const have = new Set((await nvim.keys()).map((r) => r.url));
    if (NVIM_LAZY_FILES.every((f) => have.has(BASE + f))) return;
    const total = NVIM_LAZY_PACK_SIZE;
    let done = 0;
    let lastReport = 0;
    const report = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReport < 250) return;
      lastReport = now;
      client?.postMessage({ type: 'warm-progress', done, total });
    };
    report(true);
    try {
      const pack = await download(BASE + NVIM_LAZY_PACK, (n) => { done = n; report(); });
      if (pack) await unpack(nvim, pack, have);
    } catch {
      // offline, or the cache is full: try again on the next load
    }
    done = total; // finished, or given up until the next load: either way the indicator goes away
    report(true);
  })().finally(() => { warming = null; });
  return warming;
}

/** Download lazy.pack, reporting bytes as they arrive. Undefined if it isn't this deploy's pack. */
async function download(url, progress) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!isFile(res) || !res.body) return undefined;
  const pack = new Uint8Array(NVIM_LAZY_PACK_SIZE);
  const reader = res.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > pack.length) return undefined;
    pack.set(value, size);
    size += value.length;
    progress(size);
  }
  if (size !== pack.length) return undefined;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pack));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex === NVIM_LAZY_PACK_SHA256 ? pack : undefined;
}

/** Put each file in lazy.pack that `have` lacks into the cache, as if fetched on its own. */
async function unpack(cache, pack, have) {
  const view = new DataView(pack.buffer);
  const headerLength = view.getUint32(0, true);
  const { files } = JSON.parse(new TextDecoder().decode(pack.subarray(4, 4 + headerLength)));
  let offset = 4 + headerLength;
  const puts = [];
  for (const [path, length] of files) {
    const url = BASE + 'nvim/' + path;
    const body = pack.slice(offset, offset + length);
    offset += length;
    if (have.has(url)) continue;
    puts.push(cache.put(url, new Response(body, {
      headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(length) },
    })));
  }
  await Promise.all(puts);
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
  // The refs lookup (worker/src/site.ts) goes straight to the network: never cached here, and archives stream.
  if (url.href.startsWith(BASE + 'api/')) return;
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
    // Real files (the manifest, icons, NETWORK_FILES) opened directly still come as themselves.
    // Other pages (about.html at /about) come from the cache too, under their own name.
    if (NETWORK_FILES.includes(path)) return isolate(await fetch(req));
    const html = path.replace(/\/$/, '') + '.html';
    const own = path && APP_FILES.includes(html) ? html : undefined;
    const page = own ? await cached(own) : !APP_FILES.includes(path) || path === 'index.html' ? await cached('index.html') : undefined;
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
