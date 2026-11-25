# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

VimAnywhere: real Neovim compiled to WebAssembly, running in the browser, with a custom
JS/TS frontend. We do **not** reimplement Vim — all editing logic is Neovim's.

The plan and current status live in [TODO.md](TODO.md). Read it first, and keep it updated:
tick items off as they land, and add new items you discover.

## Architecture

- **Neovim wasm** is the official nightly `wasm32-emscripten` build, vendored as a zip in
  `vendor/nvim-wasm/` (pinned by sha256). `npm run setup` (run automatically by `dev`/`build`)
  extracts it to `public/nvim/` (git-ignored).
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
  `VimAnywhere.session` is how the page calls in (`save`, `reconnected`).
- **Leaving the page:** nothing asynchronous finishes during unload, and anything that goes through
  Neovim is asynchronous. Data that must survive a reload has to already be on the page and be
  written synchronously in `pagehide`/`visibilitychange` (see `src/storage/live-unsaved.ts`).
- **Neovim side:** `src/nvim/bootstrap.lua` runs over RPC at startup. It talks back with
  `rpcnotify(chan, 'vimanywhere_<event>', ...)` / `rpcrequest(chan, 'vimanywhere_<method>')`, defines
  the `:VimAnywhere*` commands and `g:vimanywhere_*` settings. Use that prefix for anything new.
- **Storage layer** is an abstraction (OPFS / IndexedDB now, cloud later). Nothing else should
  talk to storage APIs directly.
- **Plugin fetcher** downloads repos directly from the user's browser (GitHub API + raw files,
  jsDelivr fallback, optional user-supplied CORS proxy). No proxy or backend run by us.

## Constraints

- **Static site only** for now. No server-side code.
- **Cross-origin isolation is required** (SharedArrayBuffer): the dev server must send
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- **Chromium is the primary target**, but Firefox and Safari must still load and edit;
  feature-detect (File System Access API, Keyboard Lock, etc.) and degrade gracefully.
  Never gate the whole app on a Chromium-only API.
- **No external binaries** exist in the wasm sandbox (no git, shell, curl). Anything that
  needs them must be shimmed in JS or reported clearly to the user.
  `vim.system(...):wait()` **hangs Neovim** — never call it, and intercept it before user plugins load.
- **Privacy:** user files, configs and tokens stay in the browser. Don't send them anywhere
  except the plugin hosts the user's config names.

## Conventions

- TypeScript, Vite. `npm run dev` (port 5173), `npm run build`, `npm run preview` (port 4173),
  `npm run typecheck`. To update Neovim, replace the zip in `vendor/nvim-wasm/` and its sha256 in
  `nvim-wasm.json`.
- Prefer small modules with clear boundaries under `src/`: `nvim/`, `ui/`, later `storage/`, `plugins/`.
- Debugging: the page exposes `window.editor`; `editor.nvim.request('nvim_exec_lua', [code, args])`
  is the quickest way to inspect Neovim state.
- Record spike results and non-obvious findings in `docs/`.
- Commit messages: short imperative subject; explain *why* in the body when not obvious.
