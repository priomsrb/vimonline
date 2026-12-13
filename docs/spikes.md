# Phase 0 spike results

Date: 2026-11-25. Tested in Chromium 156 (Claude desktop app's built-in browser) on Windows 11.

## 1. Neovim in the browser — WORKS

**We don't need to build Neovim ourselves (for now).** Neovim's nightly release publishes an official
prebuilt `nvim-wasm-emscripten.zip`:

- `https://github.com/neovim/neovim/releases/download/nightly/nvim-wasm-emscripten.zip` (8.3 MB zip)
- Contents: `nvim.wasm` (7.3 MB), `nvim.js` (Emscripten loader, 0.5 MB), `nvim.data` (23 MB — the
  runtime: help docs, syntax, ftplugins, …, preloaded at `/runtime`), plus a demo frontend
  (`index.html`, `app.js`, `rpc.js`, `msgpackrpc.js`, `nvim-worker.js`).
- Tested build: `NVIM v0.13.0-dev+zig`, nightly published 2026-11-25T05:21Z,
  zip sha256 `783b35fc71271237142f2033dba99aa546bd84e7ae13c32c1de6a09ee1ee8037`.
  (Nightly is overwritten daily, so we don't pin it: each checkout downloads it once and keeps it until `npm run nvim:update`.)
- Built from source with Zig ≥ 0.17.0 + emsdk 6.0.2 (`.github/scripts/build_wasm.sh`). We only need
  this if we must patch Neovim; the source is shallow-cloned in `.toolchain/neovim` (git-ignored).
- Hosting: needs COOP/COEP (SharedArrayBuffer + pthreads). `spikes/serve.mjs` sends them.

Verified via msgpack-RPC from the page:

| Check | Result |
|---|---|
| Boot to responsive RPC | ~8.5 s from navigation (23 MB `nvim.data` + very verbose debug logging in the demo worker; should drop a lot once we strip logging and cache the data) |
| `nvim_ui_attach` + `ext_linegrid` redraw | works |
| `nvim_input`, `nvim_feedkeys`, `nvim_buf_*`, `nvim_exec_lua` | work |
| Lua | PUC Lua 5.1 (no LuaJIT) |
| Vimscript | works. No vim9script (Neovim never supported it) |
| Timers (`vim.defer_fn`) | work |
| File I/O (`writefile`, `io.open`) | works, but everything is in memory (MEMFS). **Correction:** nothing is mounted with IDBFS; the build only links it (`-lidbfs.js`). We must mount persistence ourselves |
| `stdpath('config')` | `/home/user/.config/nvim` · data: `/home/user/.local/share/nvim` |
| `system('…')` | returns `''`, `v:shell_error = -1` (no shell) |
| `jobstart({'ls'})` | error E475 "not executable" |
| `vim.system({...}):wait()` | **hangs Neovim entirely** — we must shim or block this before running plugin managers |
| `has('unix')` / `has('win32')` | both 0 |

**Upstream demo frontend is buggy:** typing via its `keydown` handler did not reach Neovim, and the screen
re-rendered the intro screen after edits. Its worker logs every byte to the console. The same input
sent through `nvim_input` over RPC works fine, so this is a demo bug, not a Neovim one. We'd write our
own frontend anyway (Phase 1); the demo's worker + transport are a useful reference.

## 2. Plugin sources from the browser (CORS) — GitHub works without a proxy

| Endpoint | Readable from a page? |
|---|---|
| `api.github.com` repo / commits / `git/trees/HEAD?recursive=1` | ✅ (60 req/h unauthenticated) |
| `raw.githubusercontent.com/{o}/{r}/{ref}/{path}` | ✅ |
| `api.github.com/.../tarball` → `codeload.github.com` | ❌ CORS allows only `render.githubusercontent.com` |
| `codeload.github.com/.../tar.gz` | ❌ same (the refs Worker passes it on instead: 168 KB in 0.3 s for grug-far.nvim, 18 MB in 1.1 s for snacks.nvim; the pax `comment` is the commit id, and every file's SHA-256 matched jsDelivr's listing) |
| `github.com/{o}/{r}/archive/*.zip` | ❌ no CORS header |
| `github.com/{o}/{r}.git/info/refs` (git smart HTTP) | ❌ no CORS header → isomorphic-git needs a proxy |
| `cdn.jsdelivr.net/gh/...` file | ✅ |
| `data.jsdelivr.com/v1/packages/gh/...` listing | ✅ |
| GitLab API (`gitlab.com/api/v4/...`) | ✅ |
| Codeberg / Forgejo API | ✅ |

So the plugin fetcher = **1 GitHub API call (tree) + N raw file fetches per plugin**, jsDelivr as
fallback when rate-limited. No archive downloads.

**End-to-end test passed:** fetched `tpope/vim-surround` (5 files) from GitHub in the page, wrote it
into `~/.local/share/nvim/site/pack/plugins/start/vim-surround/` via `nvim_exec_lua`, ran
`:packloadall!` → `g:loaded_surround = 1`, `ysiw"` turned `hello world` into `"hello" world`. ~2.6 s.

## 3. Keyboard capture — NEEDS MANUAL TEST

Synthetic key events can't trigger browser shortcuts, so this needs a human in a real browser.
Test page: `spikes/keys/` (run `node spikes/serve.mjs`, open `http://localhost:8080/keys/`). It records
which combos reach the page in a normal tab, in fullscreen + Keyboard Lock, and as an installed app.

Results (Windows, normal browser tab, not fullscreen; tested by hand 2026-11-25):

| Combo | Chrome tab | Firefox tab | Vim use |
|---|---|---|---|
| Ctrl+W | ❌ | ❌ | window commands — **critical** |
| Ctrl+T | ❌ | ❌ | tag stack pop, insert-mode indent |
| Ctrl+N | ❌ | ❌ | completion, next line |
| Ctrl+Shift+T | ❌ | ✅ | — |
| Ctrl+Shift+N | ❌ | ✅ | — |
| Ctrl+Shift+W | ❌ | ❌ | — |
| Ctrl+Tab / Ctrl+Shift+Tab | ❌ | ❌ | rarely mapped |
| Ctrl+PageUp / Ctrl+PageDown | ❌ | ❌ | Neovim tab switching (`gt`/`gT` still work) |
| Ctrl+L, R, O, P, F, H, J, D, U, S, Q, 1, `[` | ✅ | ✅ | |
| Escape, F1, F5, F11 | ✅ | ✅ | |
| F12 | ✅ | ❌ | |
| Alt+F4 | ❌ | ✅ (surprisingly) | |
| Alt+Left | ❌ | ❌ | |
| Alt+D | ✅ | ✅ | |

Takeaways:
- Both browsers already let the page take most Vim keys, including Ctrl+R/O/F/D/U/L/P/H/J.
- In a normal tab, **Ctrl+W, Ctrl+T, Ctrl+N** are lost in both. These are the ones that matter for Vim.
- **Chrome fullscreen + Keyboard Lock: Ctrl+W, Ctrl+T, Ctrl+N reach the page** (tested by hand 2026-11-25).
- **Chrome installed app window (no fullscreen): every combo reaches the page**, including Ctrl+W/T/N
  (tested by hand 2026-11-25). Alt+Left showed as `–` only because the test page labelled it
  `Alt+ArrowLeft`; the raw log shows it arrived (label bug now fixed). The normal-tab Alt+Left results
  may have the same labelling problem.
- **Recommendation:** on Chromium, suggest installing the app for full Vim keys; offer fullscreen +
  Keyboard Lock as the no-install option. On Firefox (and probably Safari), use alternate bindings
  for Ctrl+W/T/N. Those decide
  whether Ctrl+W/T/N can be recovered on Chromium. Firefox has no Keyboard Lock, so its fallback is
  alternate bindings (e.g. Alt+W → `<C-w>`).

## 4. Cross-browser — NEEDS MANUAL TEST

- Chromium: ✅ boots and runs.
- Firefox (Windows): ✅ Neovim boots and works (confirmed by hand 2026-11-25).
- Safari: not tested yet.

To check Safari: open the nightly demo (`.toolchain/nvim-wasm-nightly/out`, served by
`node spikes/serve.mjs .toolchain/nvim-wasm-nightly/out 8081`) in Firefox and Safari and confirm the
intro screen renders.

## Consequences for the plan

- Use the official nightly wasm artifact, pinned by version + checksum, fetched by a script. Build from
  source only if we need patches.
- Write our own frontend (renderer + input), reusing ideas from the upstream worker/transport.
- Persistence: mount Emscripten's IDBFS (linked but unused) at `/home/user` before Neovim starts, or use OPFS.
- Phase 1 finding: `vim.system():wait()` still hangs after pthreads were fixed, so the hang isn't
  about threads. It must be intercepted in Lua before plugin managers run.
- Plugin managers: they call `git` via `jobstart` / `vim.system` / `system()`. These fail or **hang**.
  We need to intercept them (override `vim.system`, `jobstart` for `git` with a JS-backed fake via RPC
  requests from Neovim to the page) or stub the managers' install commands.
- Startup time matters: strip debug logging, cache `nvim.wasm`/`nvim.data` in a service worker, and
  consider trimming `nvim.data` (help docs are a big part).

## Phase 6 findings (plugins)

- `uv.spawn('git', …)` returns a handle with pid 0 and never calls its exit callback: that's the
  `vim.system():wait()` hang. `vim.fn.system()` fails with E475 (not executable) and `v:shell_error` -1;
  `:!cmd` returns at once with -1.
- `v:shell_error` is read-only (`nvim_set_vvar` refuses), so Lua sees the shim's exit code through a
  wrapped `vim.v`. Vimscript callers still see the real one.
- `vim.wait()` runs RPC requests from the page **unless** Neovim is already inside a request from the
  page, where the reply is never seen until the wait times out. Nested `rpcrequest` works: the page can
  call Neovim while Neovim waits on a `rpcrequest` to the page.
- Lua is **PUC Lua 5.1**: no `jit`, no `ffi`, `load()` only takes functions, `xpcall` takes no extra
  arguments, `%s` needs strings, and **coroutines can't yield across `pcall`** ("attempt to yield across
  metamethod/C-call boundary"). lazy.nvim hits all of these; plugins.lua patches them. Also,
  `coroutine.create` refuses C functions, so the patched pcall wraps them in a closure.
- Vim refuses `function! plug#begin()` unless the script is `autoload/plug.vim` (E746), even from
  `nvim_exec2`. The stand-ins are written to `/vimonline/autoload/` (not persisted) and sourced.
- GitHub from the browser: the API (CORS ok, 60 requests/h, ETag revalidation is free), jsDelivr's
  `data.jsdelivr.com/v1/packages/gh/o/r@ref?structure=flat` (file list with hashes, no rate limit, can't
  resolve a branch to a commit), raw.githubusercontent.com (CORS ok). lazy.nvim with 4 plugins:
  installed during startup in about 10 s.
- jsDelivr's listing by branch name is not "a few hours" behind: telescope.nvim `@master` was
  exactly commit b4da76b (2025-05-12) in Nov 2026, 65 commits behind, even on a cache miss. Listings by
  full commit id are exact. The listing's `hash` is base64 SHA-256 of the file, so downloads can be
  checked against it. github.com's atom feeds, `info/refs` and codeload tarballs have no CORS, so
  without the API (or a lock file) there's no way to learn a branch's current commit.
- Silent failures (`silent! au! filetypedetect *` in `filetype off`) set `v:errmsg`: the startup error
  check now looks at the message history instead.

## Phase 7 findings (PWA)

- A service worker can make a page cross-origin isolated on a host that sends no COOP/COEP: it re-wraps
  every same-origin response with the headers, then the page reloads once it's controlled. Tested with
  a plain Node static server (no headers): first load not isolated, automatic reload, Neovim runs.
- Offline: with the server stopped, a reload is served from the caches and Neovim starts normally.
- The Claude app's built-in browser refuses to register a service worker from a server it didn't
  start itself ("An unknown error occurred when fetching the script"), even though `fetch()` of the same
  URL works. Start test servers through `.claude/launch.json` / `preview_start`.
- `beforeinstallprompt` doesn't fire in the built-in browser, so the install flow and file handlers
  were tested by hand in Chrome: both work (2026-11-26).

## Smooth scrolling findings

- With a single grid, `grid_scroll` is used both for scrolling a window and for inserting/deleting lines.
  A decoration provider's `on_win` sees each redrawn window's `toprow`; an `rpcnotify` from it reaches
  the page *before* that redraw's `grid_scroll` (on_win runs during the redraw, while the UI events are
  still buffered until `flush`). Comparing `toprow` with the last one tells real scrolls apart.
- At `flush` the visible canvas still shows the previous frame, so the renderer paints into a back
  buffer and the old pixels of a scrolled region can be snapshotted from the visible canvas first.
- Scrolls longer than the window arrive as a full redraw with no `grid_scroll`, so they don't animate.
- Performance (2026-12). Composing the slide on the canvas cost about three full-region `drawImage`s per
  animation frame, plus reallocating the snapshot canvas on every wheel step. In a maximized window at
  DPR 2 (282x73 cells, a 5094x2774 canvas, ~14 MP) Chrome stuttered: frames up to 80-300 ms while
  scrolling `:h vimonline`, none over 25 ms with smooth scrolling off. Neovim answered each wheel step
  in ~4 ms and the renderer's JS took ~1 ms: the cost was GPU pixel traffic, not Neovim.
  What helps differs by engine (120 wheel steps at 60/s, 3161x1786 canvas, M1 Pro at 120 Hz; frames
  over 25 ms with smooth scroll on / off):
  - Chrome: compositor layers (a clipped element per sliding window, moved with a CSS transform,
    redrawn only when Neovim changes it) take it to 1-3 / 0.
  - Firefox: the same layers are no better than the original (~40 / 0); drawing just the region's two
    pieces into the canvas each frame gives ~20 / 0. Reading pixels back from a canvas on screen
    stalls Firefox, so nothing reads from one now: new slides take their old pixels from the back
    buffer before it's repainted. `SmoothScroll.mode` picks 'canvas' for Gecko, 'layer' otherwise.
  - Helium (Chromium 159, same GPU features in chrome://gpu as Chrome): ~50 / ~48. Even with smooth
    scrolling off, or a layer that only moves, it drops frames whenever a large area changes; a trace
    shows its GPU thread waiting on Metal back-pressure ~95% of the time (Chrome ~4%). Layers cost it
    nothing extra; drawing into the canvas each frame costs more (~65).
  - The original easing (`exp(-5t)`) still had 0.7% of the distance left when it stopped, a visible
    jump of up to ~9 px; the curve is now scaled to end at 0.
