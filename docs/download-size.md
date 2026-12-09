# Download size

Measured on the nightly of 2026-11-25 (`0.13.0-dev-2190`).

## Before

The official `nvim-wasm-emscripten.zip` gives `nvim.js` (0.5 MB), `nvim.wasm` (7.6 MB) and `nvim.data`
(23.1 MB, Emscripten's file package: all 2,194 runtime files, loaded whole before `main()`). That's
31 MB on a first visit, or ~8.4 MB if the host gzips everything (many don't gzip `.data`).

What's in `nvim.data`: `syntax/` 7.8 MB, `doc/` 5.9 MB, `lua/vim` 3.3 MB, `autoload/` 1.5 MB,
`pack/dist` 0.8 MB, `indent/` 0.7 MB, `spell/` 0.6 MB, `ftplugin/` 0.6 MB, `colors/` 0.6 MB, the rest small.
`nvim.wasm` is already stripped (4.5 MB code, 3.1 MB data).

## Now

`scripts/setup-nvim.mjs` keeps the zip's files in `.nvim/` and builds `public/nvim/` from them:

| File | Size | When |
|---|---|---|
| `nvim.js` | 0.5 MB (0.11 MB if the host gzips JS) | startup |
| `nvim.wasm.gz` | 2.2 MB | startup |
| `runtime.gz` | 0.6 MB (177 files, 2.3 MB unpacked) | startup |
| `fflate.js` | 33 KB | startup |
| `startup.json` | sizes of the startup files, for the loading bar | startup |
| `lazy/runtime/**.gz` | 2,017 files, 5.9 MB in all | on first read, then in the background |
| `lazy.pack` | the same 2,017 files in one, 6.0 MB | in the background (production only) |

So a first visit needs ~3.4 MB before Neovim runs, whatever the host compresses.

- **Compression is ours, not the host's.** The worker unpacks `nvim.wasm.gz` and `runtime.gz` with
  `DecompressionStream` (wasm through `Module.instantiateWasm` + `instantiateStreaming`), and lazy files
  with fflate's `gunzipSync`. If a host sends `.gz` files with `Content-Encoding: gzip` the browser has
  already unpacked them, so the gzip magic bytes decide, not the extension.
- **The build's own file package is bypassed.** `Module.getPreloadedPackage` returns an empty buffer, so
  the packager code in `nvim.js` only creates empty files; `installRuntime()` in the worker then fills
  them in from `runtime.gz`'s manifest.
- **Lazy files** are MEMFS nodes with the right `usedBytes` (so `stat` is right without loading) and a
  getter on `node.contents`, which MEMFS reads on any read, mmap, write or truncate. The getter does a
  synchronous XHR (allowed in workers; Neovim blocks the worker anyway). A failed fetch is `EIO`
  and logged; Neovim carries on (e.g. no syntax highlighting for that filetype). Responses with
  `Content-Type: text/html` count as missing: single-page-app hosts and Vite answer 404s with
  `index.html`, which Neovim would otherwise source.
- **Slow lazy fetches are explained.** Neovim is frozen while it waits, so the worker posts
  `lazy-fetch` start/end messages; if one takes over 300 ms the page's corner indicator names the file.
  It lingers 400 ms between fetches, since opening a buffer usually fetches several in a row. (No
  percentage: a synchronous XHR doesn't report progress.)
- **Which files are core** is the `CORE` list in `setup-nvim.mjs`: everything under `lua/vim` except
  the `_meta` stubs, `plugin/`, packaged plugins' `plugin/` files, the filetype/syntax/indent on-off
  scripts and the default colorscheme. Open the app with `?loglazy` to log every lazy load; a plain
  startup has none (a restored session loads its buffers' files), opening a buffer loads its `ftplugin/`, `indent/`, `syntax/` and treesitter
  `queries/` files (10–40 ms each in dev). A file that should be core just costs a small extra fetch.
- **Offline** (production only): the service worker caches the startup files on install, caches each
  lazy file as it's fetched, and 5 s after startup the page posts `warm`. If any lazy file isn't cached
  yet, the service worker downloads `lazy.pack` (every lazy `.gz` back to back, after a JSON index) and
  puts each file it lacks in the cache under its own URL, as if fetched on its own (`event.waitUntil`;
  if cut off, it starts over on the next load). The pack is checked against the sha256 `vite-sw.mjs`
  builds into `sw.js`, so a pack from a newer deploy is never cached under the old version. It posts
  `warm-progress` (bytes of the pack) back, shown as a percentage in the corner indicator.

  Before the pack, warming was ~2,017 separate requests (6 at a time). Measured against `vite preview`
  on the nightly of 2026-12-02: 2,017 requests, 5.93 MB of bodies + 0.74 MB of response headers (plus
  ~2,017 request headers) became 1 request, 6.02 MB (the index is 88 KB) + 347 B of headers. A first
  visit is now ~35 requests in all instead of ~2,050. Over HTTP/2 the header savings are smaller
  (HPACK), but per-request work on the CDN and in the browser is gone.
- **Loading bar:** the worker fetches all startup files in parallel (`nvim.js` and `fflate.js` as blob
  URLs so they're downloaded once, the wasm with `compileStreaming` so it compiles while it downloads)
  and counts bytes as they arrive, before decompression, against the sizes in `startup.json` (not
  Content-Length, which is the compressed size when the host compresses). Hosts that send our `.gz`
  files with `Content-Encoding: gzip` (`vite preview` does) have the browser unpack them first, so the
  worker would see 7.6 MB of wasm against a 3.4 MB total and the bar would be full at a third of the
  download: when a `.gz` file arrives without gzip's magic bytes it counts as the share of its unpacked
  size (also in `startup.json`) received. The page shows a bar only if the download is still going
  after 300 ms, so a cached start doesn't flash one.

## Not done

- `wasm-opt -Oz` on `nvim.wasm` (maybe 10–20% of the 2.2 MB); it means post-processing a build we
  don't make.
- Firefox and Safari aren't tested yet with lazy loading.
