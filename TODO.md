# Vim Online — TODO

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
- [~] **(spike)** Confirm it runs in Chrome, Edge, Firefox and Safari — Chromium ✅, Firefox ✅, Safari untested
- [x] **(spike)** CORS for plugin fetching without a proxy: GitHub API + raw ✅, jsDelivr ✅, GitLab/Codeberg API ✅;
  GitHub tarball/zip/git ❌
  - [x] End-to-end: fetched vim-surround from GitHub, installed into `pack/*/start`, `ysiw"` works
- [~] **(spike)** Keyboard capture matrix (`spikes/keys/`)
  - [x] Normal tab, Chrome + Firefox: most Vim keys reach the page; **Ctrl+W, Ctrl+T, Ctrl+N** do not (both browsers)
  - [x] Chrome fullscreen + Keyboard Lock: Ctrl+W/T/N captured ✅
  - [x] Chrome installed app window: all combos captured ✅ (no fullscreen needed)
- [x] Write findings into `docs/spikes.md` and update this plan

## Phase 1 — Core editor in the page

- [x] Project scaffold: static site, Vite + TypeScript, dev/preview servers sending COOP/COEP headers
- [x] `npm run setup` installs the Neovim wasm nightly pinned in `nvim.lock.json` (our copy in a GitHub release, sha256-checked) into `.nvim/` and repackages it into `public/nvim/`; `npm run nvim:update` pins the latest
- [x] Neovim in a Web Worker (`public/nvim-worker.js`, plain JS so Emscripten's pthread workers can reload it);
  own msgpack codec + RPC client with requests, notifications and Neovim→page requests
- [x] Startup time: ~0.3 s to ready on a warm cache (was ~8.5 s in the upstream demo, mostly its logging)
  - [x] Cold-load cost: was ~31 MB (`nvim.data` 23 MB), now ~3.4 MB to start (docs/download-size.md):
        everything gzipped and unpacked in the worker (host-independent); only the runtime files needed at
        startup are in `runtime.gz`, the other ~2000 load on first read (sync XHR) and the service worker
        fetches them in the background for offline use, as one download (`lazy.pack`, 1 request instead
        of ~2,017)
  - [x] Loading bar: "Downloading Neovim… 1.2 of 3.4 MB" in the status box if the startup download takes
        over 300 ms (the worker counts bytes against `startup.json`); the background offline download
        shows a percentage in the corner indicator. A runtime file fetched on first read that takes over
        300 ms shows "Downloading Neovim runtime: syntax/ruby.vim" there (Neovim is frozen meanwhile)
  - [ ] Test lazy runtime loading in Firefox and Safari (sync XHR in a worker, `DecompressionStream`)
  - [ ] Maybe `wasm-opt -Oz` on `nvim.wasm` (2.2 MB gzipped, the biggest startup file now)
  - [x] Reloads paint the last screen right away (~35 ms after navigation): saved to `localStorage` on
        hide/unload (`src/storage/last-screen.ts`), drawn before Neovim starts and kept up until the first
        screen after VimEnter (at most 1.5 s after attach). Keys, pastes and zoom typed meanwhile are queued
        and sent once Neovim's screen shows; mouse clicks on the old screen are ignored. Off in `?fresh`
  - [ ] An unsaved [No Name] buffer comes back with the cursor on line 1, so the screen jumps from the
        snapshot (and keys typed early act there); restore its cursor like named buffers'
- [x] `nvim_ui_attach` with `ext_linegrid`; canvas renderer — highlights, cursor shapes, underline/undercurl,
  wide chars, box-drawing stretched to cell height, resize
- [x] Keyboard → `nvim_input` (key notation, modifiers, AltGr); IME/dead keys via hidden textarea
  - [ ] Test IME (CJK) and dead keys by hand
- [x] Mouse → `nvim_input_mouse` (click, drag, wheel, right/middle)
- [x] Clipboard: `+`/`*` registers ↔ Clipboard API via a `g:clipboard` provider (falls back to last yank)
  - [x] Ctrl+C/X/V (Cmd on macOS), mode-aware: copy/cut a visual or select selection, paste in insert,
        cmdline, terminal and visual mode (and normal mode with Cmd+V); otherwise the key goes to Neovim.
        Paste uses the browser's paste event (no permission prompt); copy starts a `ClipboardItem` write
        in the key event and fills it when Neovim has yanked. `g:vimonline_clipboard_shortcuts = 0`
  - [ ] Check the real system-clipboard write by hand in Chrome, Firefox and Safari (the browser pane
        denies `clipboard-write`, so only the Neovim side was tested there)
- [~] Fonts / theme / resize: resize ✅, DPR ✅ at load; follow DPR changes (moving between monitors)
- [x] `guifont` (names + `:hN` in points) and `linespace`; zoom with Ctrl/Cmd +/-/0, Ctrl+wheel and pinch,
  kept across reloads (`src/ui/font.ts`); `g:vimonline_zoom_keys = 0` turns the keys off
  - [ ] `:b`/`:i` in `guifont`, and `guifontwide`
- [x] Loading/status overlay and error reporting (incl. "not cross-origin isolated")
- [x] Start screen (`src/nvim/intro.lua`) in place of Neovim's `:intro`: title, Vim Online keys
  and commands, notes. Virtual lines in the empty startup buffer, cleared by the first edit, split or
  buffer change; descriptions stack under keys in narrow windows. Shown only in the user's own profile,
  without a config, when the session left nothing open; `:VimOnlineIntro` shows it again
  - [x] The Issues link is clickable: a buffer-local `<LeftMouse>` map checks `getmousepos()` against
        where `layout()` put it, and opens it with `vim.ui.open`
  - [x] Its commands run when clicked; it lists only what works in the browser (`disk_access`,
        `installable` from the page)
- [x] `vim.ui.open` (`gx`, `:Open`) opens http/https/mailto links in a new tab (`vimonline_open_url`
      request, so a blocked popup is reported); anything else says it can't be opened here
  - [ ] Pointer cursor over the start screen link (the page would need the link's cells)
- [x] `:help vimonline` (`src/nvim/vimonline.txt`): user docs for every command, setting, and
  the browser's limits. bootstrap.lua writes it to `/vimonline/doc` with helptags and keeps that
  directory in 'runtimepath' after configs that reset it
- [ ] Safari check
- [x] Smooth scrolling on the page (`src/ui/smooth-scroll.ts`): animates `grid_scroll` for windows whose
  top line changed (hint from a decoration provider in bootstrap.lua), so `dd`/`o` don't animate.
  `g:vimonline_smooth_scroll` (ms or v:true, live); off by default since it lags in some browsers
  - [x] Slide on compositor layers (CSS transform) instead of redrawing the canvas every frame: it
        stuttered in a maximized window. Firefox draws the slide into the canvas instead (faster there),
        and the easing ends exactly on the line (docs/spikes.md)
  - [ ] Helium (and maybe other Chromium builds) drops frames whenever a large area of the page changes,
        smooth scrolling or not: find out why it differs from Chrome
  - [ ] Measure Safari (Playwright's WebKit wasn't installed); it uses layers
  - [ ] Shift scrolled rows' pixels in the back buffer instead of repainting the whole region on `grid_scroll`
  - [ ] Try it by hand at full frame rate (the built-in browser's hidden pane throttles animation frames)
  - [ ] Jumps longer than a screen (`Ctrl-F`, `G`, `n`) don't animate: Neovim redraws them in full. Needs
        `ext_multigrid` (`win_viewport` scroll deltas), or faking the travel from the topline hint
- [x] Overlay scrollbars, one per window (`src/ui/scrollbars.ts`): bootstrap.lua reports each window's
  text area and top/bottom line after a redraw; they fade in on scroll/hover. Drag the thumb (counted
  CTRL-E/CTRL-Y) or click the track (page). `g:vimonline_scrollbar = 0` hides them (live)
  - [ ] Position counts buffer lines, so long wrapped lines and closed folds make the thumb approximate
  - [ ] Floating windows get none
- [x] Mouse cursor per cell (`src/ui/mouse-cursor.ts`): bootstrap.lua sends the window layout after a
  redraw that changed it (`vimonline_mouse_layout`), the page picks col/row-resize on separators and
  statuslines (only with 'mouse' set), an arrow over tabline/winbar/textoff columns/float borders/images/
  cmdline, I-beam on text. Cmd (macOS) / Ctrl+click opens links (text URLs or a highlight's `url`)
  without reaching Neovim; pointer while the key is held. `g:vimonline_mouse_cursors = 0` turns it off
  - [ ] URLs wrapped onto the next screen line are only matched on the first row
  - [ ] The popup menu (drawn in the grid) gets the text cursor; it could get a pointer
- [x] Padding around the grid: `g:vimonline_padding` (px; number or
  `{top,right,bottom,left}` dict; default left/right 6, top/bottom 0; live). Padding and leftover pixels
  take the edge cells' background (`src/ui/padding-frame.ts`); `g:vimonline_padding_follow_cells = 0` → Normal's

## Phase 2 — Browser shortcut handling

- [x] Capture everything capturable with `preventDefault` while editor is focused (Phase 1)
- [x] Key mode detection: tab / fullscreen / fullscreen + Keyboard Lock / installed app (`src/browser/shortcuts.ts`)
- [x] Fullscreen toggle + Keyboard Lock (F11, `:VimOnlineFullscreen`, hint button) — tested by hand in Chrome
  - [x] Firefox fullscreen: Ctrl+W still closes the tab (no Keyboard Lock), as expected; aliases + close guard apply
- [x] `beforeunload` guard, only when closing would lose something: modified buffers hot exit can't bring
  back (`?fresh` mode, the live copy over the storage quota, 'buftype' acwrite buffers). Modified buffers
  are tracked via `OptionSet modified` (Neovim 0.13 removed `BufModifiedSet`).
  `g:vimonline_confirm_close`: 'auto' (default), 1 = also always in tab mode (the old behaviour), 0 = never
- [x] Ctrl+W in a tab asks too: the page never sees the W, but it sees Ctrl held as `beforeunload` fires.
  Choosing to stay sends `<C-w>` to Neovim (a timer that only runs if the page survived the prompt)
  - [x] Confirmed by hand (real Ctrl+W can't be scripted). The keys hint shows after it, even if dismissed before
- [x] Alternate bindings when Ctrl+W/T/N are reserved: Alt+W/T/N by default, configurable with
  `g:vimonline_key_aliases` (live; `{}` turns them off); inactive in fullscreen-locked and app modes
- [x] Hint explaining reserved keys: shown once in tab mode, again with `:VimOnlineKeys`
- [x] Touch devices: extra keys row above the on-screen keyboard (`src/ui/mobile-keys.ts`): Esc, sticky Ctrl
  (tap = next key, double-tap = lock), Tab, symbols. `g:vimonline_mobile_keys` ('auto' / 1 / 0); 'auto' hides it
  once a hardware Esc/Ctrl/Alt/Cmd is pressed. Tested in Chrome mobile emulation only
  - [ ] Test on real Android (Gboard composes words: Ctrl + letter cuts the composition short) and iOS Safari
  - [ ] Backspace on Android with an empty textarea can send no event at all; may need a sentinel character
  - [ ] Gboard fills its suggestion strip with junk from Normal-mode keys (hjkl…). It ignores autocorrect/
    spellcheck="off" and Android's no-suggestions flag, and clearing the field doesn't reset it. A password field
    hides the strip but was dropped: no swipe or voice typing, and password managers (Bitwarden) offer to autofill
- [x] Touch gestures (`src/ui/touch.ts`): one finger drags the window under it 1:1 (CTRL-E/CTRL-Y,
  `zl`/`zh` without 'wrap'), with momentum after a flick; a tap is a left click and opens the keyboard;
  long press (450 ms) + drag selects like a mouse drag (without a drag: the word, as a double click); pinch changes the font size like Ctrl+wheel (stops
  at the config's size on the way past). Tested with synthetic touch events in Chrome mobile emulation only
  - [ ] Dragging a selection to the window's edge doesn't scroll it
- [x] Touch selection menu (`src/ui/touch-menu.ts`): Copy / Cut / Paste above the finger after a long-press
  selection, or on a long press inside the visual selection (`VimOnline.touch.in_selection`). Paste reads
  the clipboard in the tap's gesture and falls back to the last copy

## Phase 3 — Files & storage

- [x] `/home/user` persisted in IndexedDB: preloaded into Neovim's MEMFS before start; the worker reports
  every write/mkdir/unlink/rmdir/rename under watched roots and the page stores it (`src/storage/`)
  - Swap files and the log aren't persisted (swap is only ever closed when Neovim deletes it)
  - [ ] Symlinks aren't persisted (the worker doesn't wrap `FS.symlink`): nvim-treesitter links its query-only
        languages (html_tags) into `site/queries/` and relinks them, with a message, on every start
- [x] Drag & drop files and folders → open as buffers (overlay while dragging)
  - [x] Dropped on the about page: kept in IndexedDB (`storage/dropped-files.ts`) across the reload into the editor
  - [x] Tested by hand in Chrome: a real disk file dropped on the about page stays linked after the reload (`:w` writes back)
- [x] Chromium: disk links (`/disk/<name>`) keep the File System Access handle; `:w` writes back to disk,
  including new files, new folders, deletes and renames inside linked folders (tested with OPFS handles)
  - Folders skip `.git`, `node_modules` etc. and files > 5 MB (limits in `disk-links.ts`); user is told what was skipped
  - `backupcopy=yes` and no backups in the file's folder, so the disk only sees the real file change
  - [x] Tested by hand with real disk files in Chrome: drop + `:w` works
  - [x] Opening a folder `:cd`s into it (before, `:e newfile` landed in `/` and was lost)
  - [ ] Re-test by hand: `:e newfile.txt` + `:w` inside an opened real folder
- [x] Neovim starts in `~`; writing anywhere outside `~` and `/disk` warns that it's memory-only
- [x] Firefox/Safari fallback: dropped/opened files are copied to `~/files` (deduped by content) and `:w` saves there
- [x] Commands: `:VimOnlineOpen`, `:VimOnlineOpenFolder`, `:VimOnlineSaveAs`, `:VimOnlineDownload`,
  `:VimOnlineReconnect`; browse stored files with `:e ~/files/` (netrw)
- [x] Disk links survive reloads: re-read at startup if permission is still granted, otherwise a
  "Reconnect" hint / `:VimOnlineReconnect` (permission prompts need a click)
- [x] `?fresh` URL starts without saved files and saves nothing (escape hatch)
- [x] URLs: `:e`/`:r`/`:source https://…` and `vim.net.request` download with the page's `fetch()`
  (`src/nvim/net.lua`, `src/files/fetch-url.ts`) instead of curl; netrw's http(s) autocmds are dropped.
  Only sites that allow CORS work (raw.githubusercontent.com, gists, jsDelivr); github.com `/blob/`
  links are read from their raw copy. `:w` to a URL is refused with a `:saveas ~/…` hint
  - [ ] Archives (`.zip`/`.tar.gz` URLs) open as text; Neovim's net.lua browses them
- [x] Disabled Neovim 0.13's autoread file watcher (`g:loaded_autoread`): no file-watch API in wasm (ENOSYS on every write)
- [x] `:VimOnlineClearAll` deletes everything saved in this browser after a confirmation: every
  profile's IndexedDB database and the app's localStorage/sessionStorage keys (not disk files, not the
  offline cache), then reloads. Other tabs close their database when it's deleted and stop saving
- [x] Images open as a picture (`src/nvim/image.lua`): the buffer holds a placeholder character per cell
  (U+100000 + row·256 + col) highlighted `VimOnlineImage_<id>_<cols>_<rows>`; the renderer reads the group
  from `hl_attr_define` (`ext_hlstate`) and draws that cell's piece. Floats, splits and scrolling need nothing
  special. Fitted to the smallest window of the tab showing it (they share the lines), never enlarged; first frame of animations
  - [ ] Images from URLs (`:e https://…/x.png` shows bytes: fetch-url.ts returns text)
  - [ ] SVG: opens as text (people edit it); a command to view it as a picture
  - [ ] Animated GIF/WebP (`ImageDecoder`, repaint only the image's cells per frame)
  - [ ] Inline images (markdown, image.nvim/snacks.image): same placeholders in extmarks/virtual lines
  - [ ] Zoom/pan (fit vs 1:1) and centring in the window
  - [ ] `'ambiwidth'=double` makes the placeholders two cells wide (`setcellwidths()` would clobber the user's)
- [ ] Forget old disk links (they accumulate; add `:VimOnlineForget` or prune unused ones)
- [x] Storage quota (`src/storage/quota.ts`): `navigator.storage.persist()` from the second visit on (Firefox
  asks the user, so not on a first look); a hint when usage passes 90% of the quota (checked at startup and every
  10 min) or a save to IndexedDB fails with a quota error. Once per load
  - [ ] Test by hand: Firefox's permission prompt, and a real quota error (Chrome devtools can lower the quota)
- [ ] Notice when a linked file changed on disk (compare `lastModified` on focus, then `:checktime`)

## Phase 4 — Session restore

All in `src/nvim/session.lua`, state under `~/.local/state/nvim/vimonline/` (so it's in browser storage).

- [x] ShaDa (history, marks, registers) via `:wshada`; persistent undo on by default (`undofile`)
  - Swap files stay memory-only on purpose (hot exit below covers crash/reload recovery)
- [x] Save every 5 s when something changed, on CursorHold/FocusLost/VimLeavePre, and when the tab is hidden/closed
  (`visibilitychange`/`pagehide` → `VimOnline.session.save(true)` + flush)
  - Opening/closing files, windows, tabs saves within ~0.3 s: a save started during unload can't finish
    (it's async: Neovim → page → IndexedDB), so a reload right after a change used to lose it
- [x] Restore on VimEnter, after the user's config: tabs, windows, buffers, cursor positions, cwd, folds
  - [x] Windows on unnamed buffers (`:vnew`, `:enew`) come back too (`blank` in 'sessionoptions'); plugin
    windows (`nofile`, quickfix…), which `blank` also brings back empty, are closed again, and an unnamed buffer
    shown in several windows comes back as one buffer in all of them, with its text (`session-windows.json`)
- [x] Hot exit: unsaved changes (named and [No Name] buffers) are stashed and restored as still-modified buffers
  - [x] Live copy: Neovim streams changed lines (`nvim_buf_attach`) to the page, which writes them to
    `localStorage` synchronously on hide/unload (`src/storage/live-unsaved.ts`), so typing right before a
    reload survives. It wins over the 5 s stash; a copy identical to the file is ignored
  - [ ] Very large unsaved buffers can exceed the `localStorage` quota (~5 MB); then the 5 s stash is the fallback
- [x] Disk files still waiting for permission open read-only, writes are blocked (no empty placeholder can
  overwrite the real file), and they reload after `:VimOnlineReconnect`; pending folders get placeholders so `cd` works
- [x] Escape hatches: `?fresh`; `:VimOnlineForgetSession`; a session that fails to load is moved to `session.vim.bad`
- [x] After `:q`, a card over the dimmed last screen instead of "reload the page" (`src/ui/exit-screen.ts`):
  "Resume session" (Enter), "Start again" (one load without the session; unsaved changes come back as
  hidden buffers), "Close" (only where the browser lets the page close the tab: an app window, a tab opened by a script, or one whose history is just this page), or safe mode; j/k (or arrows) choose, Enter runs. The close guard is off once Neovim has exited
- [x] One page per profile (`src/storage/profile-lock.ts`): a Web Lock per profile, taken before anything saved is
  read. A second tab or window waits with "Use it here" (BroadcastChannel: the holder saves, terminates Neovim
  and shows a card with its own "Use it here"), and starts by itself when the other closes. A holder that
  doesn't answer in 5 s has the lock stolen and stops without saving. `?fresh` takes no lock. Tested in Chrome
  (hand-over with unsaved changes, taking it back, closing the holder, stealing from a holder that ignores it)
  - [ ] Test in Firefox and Safari
  - [ ] A restart (config applied, Restart button) reloads the page, so a tab waiting meanwhile gets the profile
        and the restarted page shows the wait card. Rare; could hand the lock back via sessionStorage

## Phase 5 — Config (`.vimrc` / `init.lua`)

Code: `src/config/` (detection + install in `config.ts`, dialogs + startup watch in `config-ui.ts`,
the import dialog in `import-ui.ts` / `import.ts`).

- [x] Import dialog (`:VimOnlineConfigImport`, "Import" on the start screen), two steps: (1) one
  terminal command for the detected OS (links to the others) copies `~/.config/nvim`, `~/.vimrc` and
  `~/.vim`, whichever exist, as a base64 `.tar.gz`; (2) paste anywhere in the dialog, which goes
  straight to the confirmation (Neovim's config preferred). Pasted text of one file is shown with a
  Lua/Vim script choice and Continue. Dropping or choosing a file, folder or `.tar.gz` works too.
  Folders and archives go through `chooseConfig` (same shapes as GitHub repos)
  - [x] On the about page too (its `:VimOnlineConfigImport` link; the dialog's code loads on the first click,
        `src/ui/dialog.css` comes with it). The config is kept in IndexedDB (`storage/dropped-files.ts`) and
        installed before Neovim starts (`applyConfigBeforeStart`), so it loads with no confirmation and no restart
  - [ ] Try the Windows (PowerShell) command on a real Windows machine
  - [ ] Maybe a WSL tab (Neovim inside WSL: Linux paths, `clip.exe` for the clipboard)
- [x] Config files dropped onto the editor open as ordinary files (no more apply dialog there)
- [x] Dialog with preview, detected plugin manager(s), what gets backed up: Apply and restart / Cancel
- [x] Install: Neovim configs → `~/.config/nvim/`; Vim configs → `~/.vimrc` or `~/.vim/` plus a generated
  `init.vim` shim (`:h nvim-from-vim`: runtimepath/packpath + `source`). Whatever is replaced is moved
  to `*.backup-<date>` first. Restart = save session, flush storage, reload (session comes back)
- [x] Windows configs: `_vimrc` and `vimfiles/` are recognised, and CRLF line endings in config text files
  (`*.vim`, `*.lua`, `*vimrc`) are converted to LF on install, like dos2unix (files with NUL bytes untouched)
- [x] `?bare` (dev only): stock Neovim as downloaded, blank FS, none of our Lua or page features, for
  comparing regressions and performance (`src/bare.ts`)
- [x] Safe mode `?safe` (`-u NORC`: no user config, but plugins, files and session load). Offered when:
  the config reports errors at startup (`v:errmsg` at VimEnter), Neovim hasn't reached VimEnter 15 s after it
  started running (downloading Neovim doesn't count) and doesn't answer (a "Press ENTER" prompt doesn't count as stuck), or Neovim exits while starting
- [x] `:VimOnlineConfig` opens the config Neovim actually loads (the `.vimrc` behind the shim);
  `:VimOnlineConfigRemove` moves it to backups and restarts
- [x] Try a config from GitHub by URL: `<host>/<owner>/<repo>` (also `/tree/<ref>/<folder>` and
  `/blob/<ref>/<file>`; `src/config/repo-config.ts`). Runs in its own profile (`src/storage/profile.ts`:
  separate IndexedDB database and per-profile localStorage keys), so the user's own config, files and
  session aren't touched. Downloaded once before Neovim starts; `:VimOnlineConfigUpdate` pulls new
  commits, `:VimOnlineConfigKeep` installs it in the user's own profile (usual dialog and backups).
  Recognises init.lua/init.vim at the top, `nvim` folders in dotfiles repos (`.config/nvim`, stow),
  `.vimrc`+`.vim` (also `vimrc`/`vim`, `_vimrc`/`vimfiles`), a repo that is `~/.vim`, and a lone vimrc.
  `dist/404.html` is the app (GitHub Pages-style hosts), and the service worker answers every navigation
  with the app
  - [ ] Test the service worker routing by hand (the built-in browser pane can't register service workers)
  - [ ] Submodules (e.g. `.vim/bundle/*` with Pathogen) aren't downloaded; the hint says so
  - [ ] Refs with a slash (`/tree/feature/x/...`) are read as ref `feature` + path `x/...`
  - [ ] No way to list or delete trial profiles (each is an IndexedDB database `vimonline@<owner>/<repo>`)
  - [ ] On later loads, "Config from github.com/<owner>/<repo> (sha). :VimOnlineConfigUpdate …" is ~130
        characters: in a narrower window it wraps and every start stops at "Press ENTER" (`main.ts`)
- [ ] `:VimOnlineConfigRestore` to bring a backup back (today: rename it by hand, e.g. in netrw)
- [ ] Startup watchdog says "hasn't finished starting" while a `confirm()` prompt waits (vim.pack's
  "Proceed? [Y]es, (N)o" in kickstart.nvim); it only knows about "Press ENTER"
- [ ] Vim-only options (`ttymouse`, `ttyfast`…) show errors; consider silencing the common ones in the shim
- [ ] Configs to test against (open as `<host>/<owner>/<repo>`; stars and activity checked 2026-12-13)
  - Automated tests (`tests/lazyvim`-style) for one config per code path:
    - [x] `LazyVim/starter`: lazy.nvim, snacks, noice, flash, blink.cmp, mason (already `tests/lazyvim`)
    - [x] `nvim-lua/kickstart.nvim` (`tests/configs/kickstart.spec.ts`): vim.pack's prompt, Telescope, blink paths.
          Needed goto.lua to rewrite `goto` out of nested loops (guess-indent.nvim) and a patch so
          nvim-treesitter's main branch doesn't download and compile parsers (Neovim's own ones work)
    - [ ] `NvChad/starter`: base46 theme compiling (writes bytecode cache files), `v2.5` branch-vs-tag
    - [ ] `AstroNvim/template`: AstroCore/AstroLSP, heirline, resession, `version = "^5"` semver ranges
    - [ ] `nvim-mini/MiniMax/tree/main/configs/nvim-0.12`: all mini.nvim, `vim.pack` (runs git), `/tree/` URLs
  - Manual pass (different machinery or plugin-specific breakage):
    - [ ] `dam9000/kickstart-modular.nvim`: kickstart split into `lua/` modules
    - [ ] `ayamir/nvimdots`: very heavy, `jit`/ffi use, Python-dependent bits
    - [ ] `jdhao/nvim-config`: mixed Vimscript + Lua, version checks, external tools
    - [ ] `ThePrimeagen/init.lua`: small popular personal config, quick smoke test
    - [ ] `CosmicNvim/CosmicNvim`: small LSP-centred distro
    - [ ] `NormalNvim/NormalNvim`: AstroNvim-derived, heavy `jobstart`/`vim.system` (compiler, test runners)
    - [ ] `ecosse3/nvim`: web-dev focused, many plugins
    - [ ] `folke/dot`: `nvim/` inside a dotfiles repo
    - [ ] `LunarVim/LunarVim`: unmaintained, installer-based; should fail clearly
  - Vim configs (vim-plug/Vundle shim, `.vimrc` paths, error messages):
    - [ ] `amix/vimrc`: installer-based (see dotfiles detection in Phase 6)
    - [ ] `spf13/spf13-vim`: Vundle + `.vimrc.bundles` siblings
    - [ ] `thoughtbot/dotfiles`: `vimrc.bundles` sibling detection
    - [ ] `rafi/vim-config`: works in both Vim and Neovim, layered lazy.nvim config
    - [ ] `wsdjeg/SpaceVim` (archived): jsDelivr's 50 MB limit should be reported clearly
  - Skipped: `doom-neovim/doom-nvim` (archived), `LunarVim/Neovim-from-scratch` and
    `cpow/neovim-for-newbs` (stale tutorials)

## Phase 6 — Plugins (no proxy, no backend)

- [x] Fetcher: download repos straight from the user's browser (`src/plugins/github.ts`)
  - [x] GitHub API for the commit a branch/tag points at (repo + commit = 2 calls per new plugin, plus
        tags while the budget allows); file list from jsDelivr (API tree as fallback); files from
        raw.githubusercontent.com (jsDelivr as fallback). Tarballs/codeload have no CORS
  - [x] Rate limit used up → jsDelivr by branch name, with a made-up commit id (`pseudo`), and a message
  - [x] jsDelivr's copy of a branch can be months old (telescope.nvim `master` was 18 months behind,
        Nov 2026), so files from raw.githubusercontent.com are checked against the listing's hashes: an
        out-of-date copy fails clearly instead of mixing old and new files
  - [x] Full commit ids work without the API (jsDelivr lists them exactly); lazy.nvim clones get the
        commit from lazy-lock.json (plugins.lua → `--vimonline-commit`), bootstrap clone included
  - [x] Refs Worker (`worker/`, Cloudflare): `git ls-remote` for the page via git protocol v2
        `ls-refs` (not the API: no quota, no token), cached 5 min at the edge. The page uses it once
        the API limit is used up (`VITE_GIT_REFS_URL`); NvChad installed 26/27 with the API blocked
  - [x] Plugins as one archive each: the Worker passes on codeload's .tar.gz of a commit (cached for
        good), the page unpacks it (`DecompressionStream` + `tar.ts`) and falls back to file by file.
        LazyVim/starter: 6,324 requests and >2 min → 113 requests, 32 archives in ~15 s.
        `npm run dev` serves the Worker at /api/refs, so local runs use it by default
  - [x] Serve it from the site's own Worker at `/api/refs` (`worker/src/site.ts`; `npm run deploy` builds with
        `VITE_GIT_REFS_URL=/api/refs`): same origin, so previews work and no CORS
  - [x] Limit it: same-origin fetches only (`Sec-Fetch-Site`, 403 otherwise; `ALLOWED_ORIGINS` when deployed on
        its own) and 500 requests a minute per IP (Cloudflare's rate limiting binding, 429)
  - [ ] `clone -b v2.5` is taken for a tag because it looks like a version (NvChad's v2.5 is a
        branch, so lazy.nvim always offers an update): ask the refs Worker which it is when available
  - [ ] Share branch → commit lookups across profiles (lazy.nvim, telescope… are in most configs), so
        trying a second config doesn't need the API again; one large config (LazyVim, ~45 plugins)
        uses up the 60 requests an hour
  - [x] Async libuv calls (`uv.fs_*` with a callback, `uv.new_work`, `uv.new_thread`) deadlocked
        Neovim: libuv's thread pool waits for pthreads that can't start while Neovim blocks the worker
        (the build has no pre-started pthread pool). plugins.lua runs them on Neovim's thread and calls
        back on the next loop turn. LazyVim (mason.nvim promisifies every `uv.fs_*`) now starts
  - [x] Clones list tags through the refs Worker (free, all of them) instead of only when the API has
        budget to spare: lazy.nvim's `version = "*"` (LazyVim's blink.cmp) found no versions and
        installed `main`, which needs blink.lib
  - [x] LazyVim's dashboard came back as plain text: snacks.nvim takes over Neovim's empty startup
        buffer and makes it 'nofile' afterwards, and the session's live copy kept following it as
        unsaved text (session.lua now drops buffers that stop being normal, listed ones)
  - [x] LazyVim stopped at "Press ENTER" (which took the next key): noice.nvim's ffi reads failed on
        every message (plugins.lua now fills in `_G.noice_C`), and Vim Online's own messages were
        echoed during startup, before noice took over (now `VimOnline.notify`, after VimEnter)
  - [x] File pickers: `fd` (and `fdfind`) run in Lua (src/nvim/fd.lua): types, excludes,
        extensions, hidden, .gitignore (simple patterns), patterns and search paths. snacks.nvim's
        Find File works
  - [x] `goto continue` loads: loadfile/loadstring/dofile retry failed code with loops ending in a
        label rewritten to `repeat … until true` (src/nvim/goto.lua), including gotos from inner
        loops. blink.cmp's Lua matcher loads and scores correctly
  - [x] blink.cmp goes straight to its Lua matcher (its native one can't load here; plugins.lua
        patches `blink.cmp.fuzzy.download` as it loads), and `git --work-tree <dir>` is understood
  - [x] Nerd Font icons: "Symbols Nerd Font Mono" from jsDelivr (Nerd Fonts v3.4.0) as the last
        fallback in the font list, loaded after startup (src/ui/symbols-font.ts). The service worker
        keeps it in its own cache (the one cross-origin file it handles), so icons work offline
  - [x] Powerline separators (U+E0B0–E0BF) are drawn as shapes filling the cell: from a font they
        only filled the em box, leaving gaps above and below in status lines
  - [x] `rg` in Lua too (src/nvim/search.lua, with fd): search, --files, globs, types, --json with
        replacements and --passthru (grug-far's replace writes whole files back, CRLF kept), io.popen
  - [x] LazyVim pass: explorer (fs_event/fs_poll as stat timers), string.buffer stand-in, terminals
        say there's no shell, mason's registry refresh skipped, :checkhealth (ls-remote `^{}`,
        exepath, ulimit) runs without crashing
  - [x] ThePrimeagen pass: uv.cpu_info aborted Neovim (neotest) → stand-in; ffi.cdef succeeds (C
        calls still fail) so plenary loads; removed APIs filled in (vim.tbl_add_reverse_lookup for
        nvim-cmp, vim.lsp.with, …). His harpoon/99 are local plugins and his lock pins an old
        nvim-treesitter: not ours
  - [x] telescope's pickers: Lua 5.1 can't yield inside a `for … in` iterator (it's a C call
        there), and telescope reads program output that way. Files that use coroutines get those
        loops rewritten as while loops on load (goto.lua `yielding_for`; vim.loader's cache is
        cleared once). Fake process output now always arrives on a later loop turn
  - [x] plenary's Job:sync waits with vim.wait(…, fast_only), which runs no vim.schedule'd code:
        Lua programs and local git commands now finish at once and report from a libuv timer
        (downloads stay asynchronous). `git ls-files` lists the checkout's files
  - [ ] Vimscript plugins check programs with executable() and run them with system(), which
        can't be intercepted: fugitive ("cannot find 'git' in PATH"), undotree (needs `diff`)
  - [ ] Other `goto` uses (labels not at the end of a loop: plenary's profiler) still don't load
  - [ ] Profiles installed before tags came from the Worker can have plugins on a branch instead of
        their `version` (blink.cmp on `main` needs blink.lib): `:Lazy update <plugin>` fixes it
  - [ ] Once, Neovim ran out of memory (256 MB, fixed in this build) after Enter at that prompt
        over the dashboard-as-text buffer; not reproduced since
  - [x] Fresh LazyVim installs sometimes never finished starting (about 1 in 3): vim.uv.hrtime()
        reached Lua cut to 32 bits (wraps every 4.3 s), and Neovim's Lua vim.wait() times itself
        with it, so vim.wait(10) started just before a wrap kept missing its deadline while lazy's
        install waited in it. plugins.lua rebuilds hrtime from clock_gettime; 3 fresh installs in a
        row then started normally, and 500 × vim.wait(10) took at most 18 ms each
  - [x] LazyVim's f/t/F/T (and flash's `s`) errored: flash.nvim reads Neovim's search state with
        ffi. plugins.lua patches `flash.hacks` to find each match end with searchpos(…, 'cenW')
  - [ ] Other luv values over 2^31 are cut the same way (file sizes over 2 GB, get_total_memory)
  - [ ] Dotfiles detection: copy `vimrc.*` siblings (thoughtbot's `vimrc.bundles`); explain
        installer-based configs (amix/vimrc); report jsDelivr's 50 MB limit (SpaceVim) and missing repos
        instead of "rate limit"
  - [x] Optional GitHub token (`:VimOnlineGitHubToken`, kept in localStorage, sent only to api.github.com)
  - [x] Update = compare commits; only changed files are downloaded (hashes in `.git/vimonline.json`)
  - [ ] Optional user-configured CORS proxy (e.g. self-run `@isomorphic-git/cors-proxy`) → isomorphic-git
        for non-GitHub hosts (GitLab/Codeberg APIs allow CORS too and could be added directly)
  - [ ] Cache downloaded commits so a reinstall (after `:PlugClean`, `x` in lazy) needn't download again
- [x] Fake `git` (`src/plugins/git.ts`) over repos with a real-looking `.git` (HEAD, refs, packed-refs,
      config), because managers read those files: clone, fetch, checkout/switch, pull, merge, reset,
      rev-parse, log/show (one commit, no history), rev-list --count, show-ref, tag, describe, branch,
      symbolic-ref, remote, config, ls-remote; status/diff/submodule/… succeed doing nothing
- [x] Process shim (`src/nvim/plugins.lua`): `vim.uv.spawn`, `vim.system`, `vim.fn.jobstart/jobwait/
      jobstop/system/systemlist/executable`. git goes to the page; anything else fails like a missing
      program (ENOENT) and the user is told once. Lua sees `v:shell_error` through a wrapped `vim.v`.
      `vim.system():wait()` no longer hangs
- [x] LuaJIT compatibility (this Neovim is PUC Lua 5.1): `jit` table, stub `ffi`, `load(string)`,
      `loadfile`/`xpcall` 5.2 arguments, `string.format('%s', table)`, and yielding across `pcall`
      (a coroutine-based pcall inside coroutines, like coxpcall). lazy.nvim needs all of these
- [x] Plugin manager support:
  - [x] lazy.nvim: bootstrap clone, install at startup, update, lockfile, `version = "*"` (tested)
  - [x] vim-plug: built-in stand-in (`src/nvim/plug.vim`); `Plug` options (branch/tag/commit/as/dir/
        rtp/do/frozen/on), `:PlugInstall/Update/Clean/Status`, `--sync`, `plug#load` (tested)
  - [x] Vundle: built-in stand-in; `Plugin`/`Bundle`, `:PluginInstall/Update/Clean/List` (tested)
  - [x] Pathogen / native packages: nothing to install (they load what's in the dropped `.vim` folder)
  - [ ] packer.nvim, paq-nvim, mini.deps: go through the process shim, but untested
  - [ ] vim-plug/Vundle lazy loading (`on`/`for`): those plugins load at startup for now
  - [ ] Pathogen/`pack` submodules: fetch them from a dropped folder's `.gitmodules`
- [x] After applying a config, its vim-plug/Vundle plugins are installed and the editor restarts; later
      missing plugins get an Install hint. Startup errors aren't blamed on the config while plugins are
      missing, and the stuck-startup watchdog waits while downloads run
- [x] Startup error hint only counts errors the user saw (`silent!` failures set `v:errmsg` too)
- [x] Progress indicator for downloads (`src/ui/progress.ts`)
- [x] Clear messages for what can't work: programs (make, cc, curl…) get one notice each; shell `do`
      hooks; non-GitHub hosts
- [ ] Plugins using LuaJIT-only syntax (`goto`, hex escapes in strings) or real ffi can't load; consider
      detecting that and explaining it
- Known limit (see AGENTS.md, "RPC gotcha"): `vim.wait()` inside a request from the page never sees the
  page's reply; Lua that must wait for the page uses `rpcrequest`, and page → Neovim calls stay short

## Phase 7 — PWA (optional install)

- [x] Web app manifest + service worker (offline cache of app + wasm). `scripts/vite-sw.mjs` writes
      `dist/sw.js` with the file list at build time; Neovim's files have their own cache, versioned by
      content hash, so app updates don't download it again. Pages are network-first, everything else
      cache-first. Production builds only (dev would cache Vite's modules)
- [x] The service worker adds COOP/COEP to what it serves, so static hosts that can't set headers
      (GitHub Pages) work after one automatic reload (guarded against reload loops)
- [x] Install prompt (opt-in, never forced): `beforeinstallprompt` is kept for an **Install app** button in
      the keys hint and `:VimOnlineInstall`
- [x] Recommend installing on Chromium: the keys hint offers it alongside fullscreen
- [x] Icons: 192/512 PNG, maskable 512, SVG favicon, apple-touch-icon (`scripts/make-icons.mjs`)
- [x] File handling: `file_handlers` for common text/code types + `launchQueue`; files open linked to
      disk like a drop. `launch_handler: focus-existing` sends them to the open window
- [x] Test the install flow and "Open with" by hand (the built-in test browser has no install support):
      `:VimOnlineInstall` and "Open with Vim Online" both work (tested by hand 2026-11-26)
- [x] Two windows (a tab and the app) ran separate Neovims on the same `~` storage: one page per profile now
      (Phase 4)
- [ ] Tell the user when a new version is ready (a waiting service worker) instead of only on next load

## Launch (public at usevim.online)

- [x] Third-party licences served at `/licenses/` (`public/licenses/`: Neovim's LICENSE.txt, fflate, and a
  README listing what isn't in Neovim's list); README, `:help vimonline-licenses`
  - [ ] `public/licenses/neovim.txt` is a copy: refresh it after `npm run nvim:update` if Neovim's changes
  - [x] unibilium (LGPL-3) and xdiff (LGPL-2.1+) are statically linked into Neovim's wasm, like Neovim's own
        release builds: `public/licenses/README.txt` says where their source and Neovim's (to rebuild with a
        modified copy) are
- [x] Privacy notes in the README and `:help vimonline-privacy`; GitHub Issues link on the start screen, in
  `:help vimonline-issues` and the README
- [x] README rewritten for users (was "will live at…", "Planned features")
- [x] The rename to Vim Online had turned the Lua global `VimAnywhere` into `Vim Online` in three snippets the
  page sends (syntax errors): saving the session when the tab is hidden, `Editor.message` (fell back to echo)
  and the session's reconnect after `:VimOnlineReconnect`
- [x] Two tabs/windows on one profile: one runs at a time, with "Use it here" (Phase 4)
- [x] Page title before the app loads still said "VimOnline"
- [x] Pin the Neovim build used for production: `nvim.lock.json` + a copy of each zip as a release of this repo
- [x] Make the repo public (history scanned for secrets, commit emails moved to the GitHub noreply address)
- [x] Deploy by hand to Cloudflare: `wrangler.toml`, `public/_headers`, `npm run deploy` / `deploy:preview` /
  `deploy:promote` (docs/deploy.md)
- [x] Buy usevim.online (Cloudflare Registrar, 2026-12-13); `routes` in wrangler.toml
- [x] First deploy (2026-12-14): usevim.online live; headers on the first response, `/<owner>/<repo>`, service
  worker reloads, `/api/refs` refs and archives checked in Chromium
- [ ] Test on the real host: done in Chromium (service worker, `/<owner>/<repo>`, headers); still to check: install
  as an app, offline, the Reload hint after a second deploy, Firefox and Safari
- [ ] Safari: at least load and edit
- [x] About page at `/about` (`about.html`, a second Vite page; the service worker serves it from the cache under
  its own name instead of the app)
- [x] `/` shows the about page (`src/about/`; index.html's inline script decides before the first paint): the
  editor starts directly for `/<owner>/<repo>`, `?fresh`/`?safe`/`?bare`, the installed app, its own history
  entry (reload, Back/Forward), or "Always start the editor" (checkbox, `g:vimonline_start_page`). Linked from
  the README, `:help g:vimonline_start_page` and the screen after `:q`
  - [x] A link to it on the start screen (intro.lua): the title
  - [ ] Once the launch traffic has passed: turn `PREPARE_OFFLINE` on in `src/about/about.ts`, so the about page
        installs the service worker (and with it the editor, ~3.5 MB) and the editor starts faster the first time
- [x] Search engines and link previews: the about page's text is in the HTML (`vite.config.ts` puts
  `content.html` into index.html and about.html), a description, canonical `https://usevim.online/`, Open Graph
  and Twitter tags with `public/social.png` (`scripts/make-social-image.mjs`), JSON-LD, `robots.txt` and
  `sitemap.xml`; `/<owner>/<repo>` and `?tutor`/`?fresh`/… get `noindex` (index.html's inline script)
  - [x] Google Search Console: site added, sitemap submitted (2026-12-15)
  - [x] Bing Webmaster Tools: site added (2026-12-15); link preview checked on opengraph.xyz
- [x] Automated end-to-end tests (Playwright, `tests/`): `npm test` for editing through the keyboard, files
  under ~ and the session across a reload, hot exit, lazy runtime files, the rg/fd/git shims, async libuv
  calls; `npm run test:lazyvim` for LazyVim/starter (install, restart, pickers, explorer, flash, blink.cmp,
  grug-far, terminal, :Lazy/:Mason, :checkhealth)
  - [x] Run them in CI (GitHub Actions): `ci.yml` (typecheck, build, refs Worker tests, `npm test`) on every push
        to main and pull request; `nightly.yml` (lazyvim, configs) nightly and by hand, with the workflow's token
    - [ ] Scheduled workflows stop after 60 days without a commit to the repo: re-enable from the Actions tab
  - [ ] Firefox (and WebKit) projects for the basic suite
  - [ ] More configs (NvChad, a vim-plug one) in the slow suite (`tests/configs`; kickstart.nvim is there)
  - [ ] A reload within 5 s of opening a file restores its unsaved changes but not which buffer was current:
        the session is only saved every 5 s, and its pagehide save can't finish (found while writing the tests)

## Phase 8 — Accounts & cloud (final step)

- [ ] Choose a backend (hosting is Cloudflare, docs/deploy.md: Workers + D1/R2 and a login provider fit there)
- [ ] Login
- [ ] Per-user settings and config sync
- [ ] Online file storage (storage layer already abstracted in Phase 3)
- [ ] Session sync across devices

---

## Decisions

- **Neovim**, not classic Vim (vim.wasm is stuck on 8.1/2019). Must support both `.vimrc` and `init.lua`.
- **Chromium first**, but Firefox/Safari must run with reduced features.
- **Purely static** for now — no backend, no proxy we host. Plugin downloads go directly from the user's browser.
- **Hosting:** static, at [usevim.online](https://usevim.online) on Cloudflare, deployed by hand (docs/deploy.md; the service worker covers
  hosts that can't send COOP/COEP); the optional refs lookup runs in the site's Worker at `/api/refs`.
- **PWA:** installable, opt-in.
