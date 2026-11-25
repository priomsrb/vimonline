# VimAnywhere — TODO

Real Neovim (compiled to WebAssembly) running in the browser, with file drag & drop,
local saving, session restore, and `.vimrc` / `init.lua` + plugin support.

Legend: `[ ]` todo · `[~]` in progress · `[x]` done · **(spike)** = de-risking experiment

---

## Phase 0 — Spikes (prove the risky parts before building on them)

Results: [docs/spikes.md](docs/spikes.md)

- [x] **(spike)** Run upstream Neovim wasm in a browser — official nightly `nvim-wasm-emscripten.zip`
  works (v0.13.0-dev); no need to build from source for now
  - [x] RPC (`nvim_ui_attach`, `nvim_input`, `nvim_exec_lua`), Lua 5.1, Vimscript, timers, file I/O work
  - [x] No shell/jobs: `system()` returns empty, `jobstart` errors, `vim.system():wait()` **hangs**
  - [ ] Build from source on Windows (Zig ≥ 0.17 + emsdk 6.0.2) — only if we need patches
- [~] **(spike)** Confirm it runs in Chrome, Edge, Firefox and Safari — Chromium ✅, others need a manual test
- [x] **(spike)** CORS for plugin fetching without a proxy: GitHub API + raw ✅, jsDelivr ✅, GitLab/Codeberg API ✅;
  GitHub tarball/zip/git ❌
  - [x] End-to-end: fetched vim-surround from GitHub, installed into `pack/*/start`, `ysiw"` works
- [~] **(spike)** Keyboard capture matrix — test page ready at `spikes/keys/`, needs a manual run in
  normal tab / fullscreen + Keyboard Lock / installed app, in Chrome and Firefox
- [x] Write findings into `docs/spikes.md` and update this plan

## Phase 1 — Core editor in the page

- [ ] Project scaffold: static site, Vite + TypeScript, dev server sending COOP/COEP headers
- [ ] Script to fetch the pinned Neovim wasm artifact (version + sha256), mirrored so nightly churn can't break us
- [ ] Load Neovim wasm in a Web Worker; msgpack-RPC transport to the main thread (no debug log spam)
- [ ] Startup time: cache `nvim.wasm`/`nvim.data`, consider trimming `nvim.data` (currently ~8.5 s to ready)
- [ ] `nvim_ui_attach` with `ext_linegrid`; renderer (canvas or DOM grid) — highlights, cursor, resize
- [ ] Keyboard input → `nvim_input` (correct key notation, modifiers, IME/compositions, dead keys)
- [ ] Mouse input → `nvim_input_mouse`
- [ ] Clipboard integration (`+`/`*` registers ↔ Clipboard API)
- [ ] Fonts / theme / resize handling; works at different DPRs
- [ ] Loading screen and error reporting

## Phase 2 — Browser shortcut handling

- [ ] Capture everything capturable with `preventDefault` while editor is focused
- [ ] Fullscreen toggle + Keyboard Lock API (Chromium) to capture Ctrl+W etc.
- [ ] `beforeunload` guard so Ctrl+W never silently closes the tab with unsaved work
- [ ] Configurable alternate bindings for reserved keys (e.g. Alt+W → `<C-w>`) for non-Chromium
- [ ] Small UI hint explaining which keys are unavailable in the current mode

## Phase 3 — Files & storage

- [ ] Virtual filesystem for Neovim backed by persistent browser storage (OPFS, IndexedDB fallback)
- [ ] Drag & drop files into the editor → open as buffers
- [ ] Chromium: keep `FileSystemFileHandle` from drop / `showOpenFilePicker`; `:w` writes back to disk
- [ ] Chromium: open a local folder (`showDirectoryPicker`) as a workspace
- [ ] Firefox/Safari fallback: `:w` saves to browser storage; explicit "download" command
- [ ] Ex commands / UI for open, save-as, download, list stored files
- [ ] Persist file-handle permissions across reloads (re-request permission on restore)

## Phase 4 — Session restore

- [ ] Persist shada (history, marks, registers), undo files, swap dir in browser storage
- [ ] Auto `:mksession` on change / periodically / `visibilitychange` / `pagehide`
- [ ] Restore session on startup (buffers, windows, tabs, cursor positions)
- [ ] Re-link restored buffers to their disk file handles where available
- [ ] "Start fresh" escape hatch if a session breaks startup

## Phase 5 — Config (`.vimrc` / `init.lua`)

- [ ] Detect dropped `.vimrc`, `_vimrc`, `init.vim`, `init.lua` (and a dropped `nvim/` config folder)
- [ ] Prompt: "Apply this config?" with preview; store it as the user's config
- [ ] Support both: `.vimrc` sourced as vimscript, `init.lua` as Neovim's config
- [ ] Safe mode: start without config if it errors on load
- [ ] Settings page to view/edit/remove the stored config

## Phase 6 — Plugins (no proxy, no backend)

- [ ] Fetcher: download repos straight from the user's browser
  - [ ] GitHub via trees API + raw files (or tarball if CORS allows) — primary
  - [ ] jsDelivr fallback
  - [ ] Optional user-configured CORS proxy (e.g. self-run `@isomorphic-git/cors-proxy`) → isomorphic-git for non-GitHub hosts
  - [ ] Optional GitHub token setting (raises API rate limit 60 → 5000/h)
  - [ ] Cache by commit SHA; update = compare SHA
- [ ] Install plugins into Neovim's `packpath` / plugin manager's expected dirs
- [ ] Plugin manager support (parse config, fetch, satisfy the manager's commands):
  - [ ] vim-plug (`Plug`, `:PlugInstall`, `:PlugUpdate`, `:PlugClean`)
  - [ ] Vundle (`Plugin`, `:PluginInstall`)
  - [ ] Pathogen / native packages (`pack/*/start`, `pack/*/opt`)
  - [ ] lazy.nvim (Lua specs; bootstrap clone of lazy itself)
  - [ ] packer.nvim
  - [ ] paq-nvim
  - [ ] Approach: intercept the managers' `git` / `system()` / `jobstart` / `vim.system` calls with a JS-backed shim where possible, otherwise stub their commands
  - [ ] Guard `vim.system():wait()` — it hangs Neovim in wasm today
- [ ] Progress UI for downloads
- [ ] Clear messages for plugins that can't work (need external binaries: fzf, coc.nvim, LSP servers, compiled parts)

## Phase 7 — PWA (optional install)

- [ ] Web app manifest + service worker (offline cache of app + wasm)
- [ ] Install prompt (opt-in, never forced)
- [ ] Use installed-window shortcut behaviour found in the Phase 0 keyboard spike
- [ ] File handling: register as handler for text files (`file_handlers`) where supported

## Phase 8 — Accounts & cloud (final step)

- [ ] Choose backend / hosting (must send COOP/COEP headers)
- [ ] Login
- [ ] Per-user settings and config sync
- [ ] Online file storage (storage layer already abstracted in Phase 3)
- [ ] Session sync across devices

---

## Decisions

- **Neovim**, not classic Vim (vim.wasm is stuck on 8.1/2019). Must support both `.vimrc` and `init.lua`.
- **Chromium first**, but Firefox/Safari must run with reduced features.
- **Purely static** for now — no backend, no proxy we host. Plugin downloads go directly from the user's browser.
- **Hosting:** localhost for now.
- **PWA:** installable, opt-in.
