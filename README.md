# VimAnywhere

Real Neovim in the browser, compiled to WebAssembly.

Planned features: drag & drop files, save back to disk (Chromium) or browser storage,
session restore, `.vimrc` / `init.lua` support with automatic plugin install, optional PWA
install. See [TODO.md](TODO.md) for the plan and status.

Status: Phase 1 — Neovim runs in the page with keyboard, mouse and clipboard. Nothing is saved yet.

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
