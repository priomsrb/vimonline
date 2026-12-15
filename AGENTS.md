# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

Vim Online: real Neovim compiled to WebAssembly, running in the browser, with a custom
JS/TS frontend. We do **not** reimplement Vim — all editing logic is Neovim's.

The plan and current status live in [TODO.md](TODO.md). Read it first, and keep it updated:
tick items off as they land, and add new items you discover.

## Architecture

- **Neovim wasm** is the official nightly `wasm32-emscripten` build, pinned by `nvim.lock.json`: a copy of
  the zip kept as a release of this repo (Neovim replaces its nightly every night), with its checksum and
  when it was published and retrieved. `npm run setup` (run automatically by `dev`/`build`) installs that
  build into `.nvim/` (git-ignored); `npm run nvim:update` pins the latest nightly (docs/deploy.md).
  `.nvim/.nightly.json` records which build is installed. It then repackages it into `public/nvim/`
  (git-ignored): gzipped wasm, a small "core" runtime package, and every other runtime file gzipped on its
  own and loaded the first time Neovim reads it. See [docs/download-size.md](docs/download-size.md).
  `public/licenses/` holds the licences of everything the site serves (Neovim's LICENSE.txt is a copy):
  keep it in step when the page starts serving or loading something new.
- **Worker:** `public/nvim-worker.js` is plain JS on purpose. Emscripten starts pthreads by loading
  the worker's own URL as a classic script, so it can't be bundled or contain ES imports, and it's
  wrapped in an IIFE because it shares the global scope with `nvim.js`.
- **Stdin** goes through a SharedArrayBuffer ring + libuv's shared `readable[]` counters
  (`src/nvim/shared.ts`); Neovim blocks the worker, so postMessage can't carry input.
- **Main thread:** `src/nvim/client.ts` (RPC), `src/ui/renderer.ts` (canvas, `ext_linegrid`),
  `src/ui/keys.ts` (key notation), `src/browser/shortcuts.ts` (reserved keys, fullscreen +
  Keyboard Lock, aliases, close guard), `src/editor.ts` (wiring: input, mouse, clipboard, resize).
- **Files:** Neovim's FS is Emscripten MEMFS. The page preloads `/home/user` (IndexedDB,
  `src/storage/home-store.ts`) and readable disk links (`/disk/*`, `src/storage/disk-links.ts`) in the
  init message. After that the worker can't receive messages, so (1) the worker wraps `FS.close/mkdir/
  unlink/rmdir/rename` and posts every change (`FsOp`) to the page, which routes it (`fs-sync.ts`), and
  (2) the page puts new files into the running Neovim over RPC (`files/inject.ts`, chunked).
  Anything sent over RPC must stay under `MAX_MESSAGE_BYTES` — split or hash big payloads.
- **Sessions:** `src/nvim/session.lua` runs right after the bootstrap, before `nvim_ui_attach` (Neovim
  only loads the user's config and plugins once a UI attaches); it restores on VimEnter. Global
  `VimOnline.session` is how the page calls in (`save`, `reconnected`).
- **One page per profile:** `src/storage/profile-lock.ts` holds a Web Lock for the profile, taken in `boot()`
  before anything saved is read; another page waits, or asks for it ("Use it here") and the holder saves and
  stops. Anything new that writes per-profile state must stop when `savingStopped` is set in `main.ts`.
- **Leaving the page:** nothing asynchronous finishes during unload, and anything that goes through
  Neovim is asynchronous. Data that must survive a reload has to already be on the page and be
  written synchronously in `pagehide`/`visibilitychange` (see `src/storage/live-unsaved.ts`).
- **Images:** `src/nvim/image.lua` (after net.lua) opens image files as one placeholder character per cell
  (U+100000 + row·256 + col) with highlight `VimOnlineImage_<id>_<cols>_<rows>`; the page decodes the file
  (sent as base64) and the renderer draws each placeholder cell's piece of the picture, recognising the group
  through `ext_hlstate`. Keep `ext_hlstate` on in `nvim_ui_attach`.
- **Startup screen:** the screen is saved the same way (`src/storage/last-screen.ts`) and painted on the
  next load before Neovim is up. The renderer holds its paints until the first flush after VimEnter, and
  `Editor` queues input until then (`whenLive`): input sent earlier would reach Neovim before the
  config and session are loaded.
- **About page at `/`:** `index.html`'s inline head script picks the about page (`src/about/`) or the editor
  before the first paint, and `src/start.ts` loads only that one's code. Rules and keys are in
  `src/about/start-page.ts`: keep the inline copy in step. The editor's entry at `/` is marked in
  `history.state`, so reloads stay in the editor and Back returns to the about page; don't replace that state.
  The about page's text (`src/about/content.html`) is put into the HTML at build time (`vite.config.ts`,
  `#about`) so search engines and link previews see it without JavaScript; the editor removes it (`start.ts`).
  The head's description, Open Graph tags and JSON-LD must follow changes to what the page says; redraw
  `public/social.png` with `scripts/make-social-image.mjs` when the hero changes. The README's screenshots
  (`docs/images/`) are redrawn by `scripts/make-readme-images.mjs` when what they show changes.
- **Start screen:** `src/nvim/intro.lua` runs after session.lua (so its VimEnter sees the restored session)
  and draws virtual lines in the empty startup buffer. Only automatic in the user's own profile without a
  config (`intro` editor option); its keys and commands list must follow changes to them.
- **Neovim side:** `src/nvim/bootstrap.lua` runs over RPC at startup. It talks back with
  `rpcnotify(chan, 'vimonline_<event>', ...)` / `rpcrequest(chan, 'vimonline_<method>')`, defines
  the `:VimOnline*` commands and `g:vimonline_*` settings. Use that prefix for anything new.
  `src/nvim/vimonline.txt` is `:help vimonline` (installed by bootstrap.lua): keep it in step with
  new or changed commands, settings and user-visible behaviour, like the README.
- **Profiles:** `/<owner>/<repo>` URLs try a config from GitHub in a separate profile
  (`src/storage/profile.ts`, `src/config/repo-config.ts`): its own IndexedDB database and its own
  localStorage keys (`profileKey()`). Anything new that saves per-user state must be per profile too.
  `index.html` computes the profile id itself (for the last screen): keep it in sync with `profileIdOf`.
- **Storage layer** is an abstraction (OPFS / IndexedDB now, cloud later). Nothing else should
  talk to storage APIs directly.
- **Plugins:** `src/nvim/plugins.lua` (runs after bootstrap, before the user's config) replaces
  `vim.uv.spawn`, `vim.system`, `io.popen`, `termopen` and Lua's `vim.fn.jobstart/system`. `git`
  goes to the page (`vimonline_git` notify / `vimonline_git_sync` request), `fd` and `rg` run
  in Lua (`src/nvim/search.lua`, for pickers and grug-far), terminals show a message, and anything
  else fails as "not installed". Fake processes report from a libuv timer, so plenary's
  `Job:sync` (`vim.wait(…, fast_only)`) sees them; only git downloads stay asynchronous. It also
  fills in what LuaJIT has and PUC Lua 5.1 lacks (`jit`, `ffi` stub, `string.buffer`, yielding
  across `pcall`; `src/nvim/goto.lua` rewrites `goto continue`, gotos out of nested loops, and iterators that yield),
  libuv pieces the build lacks (thread pool, file watching, `cpu_info`, a 64-bit `hrtime`),
  functions newer Neovim removed, and patches plugin modules that would try what can't work here
  (`patches`: blink.cmp's native matcher, mason's registry, nvim-treesitter's parser builds). The page's `src/plugins/git.ts` emulates git on top of `repo.ts` (one commit's
  files plus a real-looking `.git`) and `github.ts` (GitHub API for commits, jsDelivr/raw for files;
  no proxy). Once the API limit is used up, the optional refs lookup (`worker/`, `VITE_GIT_REFS_URL`)
  says which commit a branch or tag points at, and passes on GitHub's .tar.gz of a commit so a plugin
  is one download (`src/plugins/tar.ts` unpacks it; any failure falls back to file by file). It's served
  at `/api/refs` on the site's own origin: by the site's Worker in production (`worker/src/site.ts`,
  same-origin fetches only, rate-limited) and by `npm run dev`/`preview` (`scripts/vite-refs.ts`). Vimscript `system()`/`jobstart()` can't be intercepted, so vim-plug and Vundle
  are replaced by `src/nvim/plug.vim`, which is sourced as `/vimonline/autoload/*.vim` (Vim requires
  `plug#begin` to live in `autoload/plug.vim`).
- **PWA:** `public/manifest.webmanifest` + `src/pwa/sw.js` (plain JS, not bundled: `scripts/vite-sw.mjs`
  copies it to `dist/sw.js` after a build and fills in the file lists and cache versions). It caches the
  app and Neovim (separate caches, content-hashed) and adds COOP/COEP to what it serves, so header-less
  hosts work after one reload (`src/pwa/pwa.ts`). It's off in dev. Cross-origin requests (plugin
  downloads) are never touched, except the Nerd Font symbols font (`SYMBOLS_FONT_URL`, which the
  build reads from `src/ui/symbols-font.ts`): kept in its own cache for offline icons. `src/pwa/pwa.ts` also keeps `beforeinstallprompt` (opt-in install) and
  feeds `launchQueue` files (manifest `file_handlers`) to `FileManager.openHandles`.
- **URLs:** `src/nvim/net.lua` (runs after plugins.lua) replaces `vim.net.request` (curl) and
  Neovim's `plugin/net.lua` with requests to the page (`src/files/fetch-url.ts`, `fetch()`; the body
  comes back as a temp file through `inject.ts`), and handles `:e`/`:r`/`:source https://…`
  synchronously. CORS decides which sites work.
- **RPC gotcha:** while Neovim handles a request from the page, a `vim.wait()` inside it never sees a
  reply the page sends back as another request. Lua that must wait for the page uses `rpcrequest`
  (nested requests do work); keep page → Neovim requests short.

## Constraints

- **Static site.** The app needs no server. The one server piece is the optional refs lookup
  (`worker/`, run by the site's Cloudflare Worker at `/api/refs`, or as a Worker of its own): it only
  looks up public GitHub refs and passes on their archives, holds no secrets, stores nothing, and the
  app must keep working without it (`VITE_GIT_REFS_URL` unset in a build, or a host that doesn't serve it).
- **Cross-origin isolation is required** (SharedArrayBuffer): the dev server must send
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
  (production builds also get them from the service worker).
- **Chromium is the primary target**, but Firefox and Safari must still load and edit;
  feature-detect (File System Access API, Keyboard Lock, etc.) and degrade gracefully.
  Never gate the whole app on a Chromium-only API.
- **No external binaries** exist in the wasm sandbox (no git, shell, curl). Anything that
  needs them must be shimmed in JS or reported clearly to the user. A real `uv.spawn` "succeeds" but
  never exits, so the real `vim.system(...):wait()` **hangs Neovim**; `plugins.lua` replaces them all.
- **No threads for libuv.** Its thread pool (async `uv.fs_*`, `uv.new_work`, `uv.new_thread`, async
  `getaddrinfo`) can't start while Neovim blocks the worker, and Neovim then hangs for good.
  `plugins.lua` runs those calls on Neovim's thread and calls back on the next loop turn.
- **Lua is PUC 5.1, not LuaJIT.** No `goto` (plugins.lua rewrites `goto continue` and jumps out of
  nested loops when code fails to load), no hex string escapes, no ffi, and no yielding across `pcall` (plugins.lua
  patches that too). Integers that reach Lua from C are 32-bit (wasm32): anything over 2^31 wraps,
  which broke `vim.uv.hrtime()` and with it `vim.wait()` (plugins.lua rebuilds hrtime).
- **Privacy:** user files, configs and tokens stay in the browser. Don't send them anywhere
  except the plugin hosts the user's config names. The refs lookup sees only public repository
  names (and the user's IP); never send it files, configs or the GitHub token. The Nerd Font
  symbols font comes from jsDelivr (a fixed, public URL: nothing about the user is sent).

## Conventions

- TypeScript, Vite. `npm run dev` (port 5173), `npm run build`, `npm run preview` (port 4173),
  `npm run typecheck`. To move to the latest Neovim nightly, run `npm run nvim:update`.
- Deploys are by hand to Cloudflare: `npm run deploy` (or `deploy:preview` then `deploy:promote`), see
  [docs/deploy.md](docs/deploy.md). `public/_headers` sets the production headers.
- Tests: `npm test` (Playwright, `tests/basic`, offline) after any change to the page or the Lua side;
  `npm run test:lazyvim` (`tests/lazyvim`, downloads LazyVim/starter) and `npm run test:configs` (`tests/configs`:
  kickstart.nvim…) after changes to plugins.lua, search.lua, goto.lua, git or downloads. Tests drive keys through `page.keyboard` and read state over RPC
  (`tests/helpers.ts`: `lua()`, `screenText()`). A new workaround for a plugin gets a test there.
  `npm run dev:lan` serves https://<LAN IP>:5174 (self-signed) for testing on a phone: plain http on a
  LAN IP isn't a secure context, so SharedArrayBuffer is unavailable there.
- Prefer small modules with clear boundaries under `src/`: `nvim/`, `ui/`, later `storage/`, `plugins/`.
- Debugging: the page exposes `window.editor`; `editor.nvim.request('nvim_exec_lua', [code, args])`
  is the quickest way to inspect Neovim state.
- `?bare` (`npm run dev` only, `src/bare.ts`): Neovim's official build exactly as downloaded (`.nvim/`, served
  at `/__nvim-stock/` by `scripts/vite-stock-nvim.ts`, whole `nvim.data`, no lazy runtime), a blank
  filesystem and none of our Lua; the page keeps only the stdin ring/RPC, renderer (no smooth scroll), keys
  and resizing. Use it to tell our regressions and slowdowns from Neovim's. `tests/basic/bare.spec.ts` keeps it working.
- The service worker serves `index.html` cache-first (a reload never waits for the network; a new
  deploy shows a Reload hint): test production changes on a fresh origin or expect them one reload late.
- Record spike results and non-obvious findings in `docs/`.
- Commit messages: short imperative subject; explain *why* in the body when not obvious.
