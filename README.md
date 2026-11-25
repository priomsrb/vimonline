# VimAnywhere

Real Neovim in the browser, compiled to WebAssembly.

Planned features: drag & drop files, save back to disk (Chromium) or browser storage,
session restore, `.vimrc` / `init.lua` support with automatic plugin install, optional PWA
install. See [TODO.md](TODO.md) for the plan and status.

Status: Phase 3 — Neovim runs in the page with keyboard, mouse and clipboard; files are saved.

## Files

- **Drag files or folders** onto the editor, or use `:VimAnywhereOpen` / `:VimAnywhereOpenFolder`.
- **Chrome/Edge:** they stay linked to your disk (under `/disk/` in Neovim) and `:w` saves back to the
  original. After a reload, Chrome may ask for permission again: click **Reconnect** or run
  `:VimAnywhereReconnect`.
- **Firefox/Safari:** files are copied into browser storage (`~/files/`) and `:w` saves there. Use
  `:VimAnywhereDownload` to save a copy to your computer.
- Everything under `~` (your config, plugins, files saved in the browser) is kept between visits.
- `:VimAnywhereSaveAs` saves the current buffer to a new file on your computer.
- If a saved config breaks startup, open the page with `?fresh` to start without it.

## Sessions

Your windows, tabs, open files, cursor positions, command history, undo history and even unsaved
changes come back when you reopen the page. They're saved every few seconds and when the tab is hidden.
`:VimAnywhereForgetSession` starts over.

## Keys the browser keeps

In a normal browser tab, Ctrl+W, Ctrl+T and Ctrl+N go to the browser. VimAnywhere gives you:

- **Alt+W / Alt+T / Alt+N** as stand-ins (change with `let g:vimanywhere_key_aliases = {...}`,
  or `{}` to turn them off).
- **F11** or `:VimAnywhereFullscreen`: fullscreen with Keyboard Lock (Chrome/Edge), where every key
  reaches Neovim. Hold Esc to leave.
- **Install as an app** (Chrome/Edge): every key reaches Neovim without fullscreen.
- `:VimAnywhereKeys` explains what applies right now.

## Run it

Requires Node.js 20+.

```sh
npm install
npm run dev      # http://localhost:5173
```

`npm run build` writes a static site to `dist/`. It must be served with these headers, or
Neovim can't start (it needs SharedArrayBuffer):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`npm run preview` serves `dist/` with them.
