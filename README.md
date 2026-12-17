# Vim Online

Real Neovim in the browser, compiled to WebAssembly: [usevim.online](https://usevim.online).

![Vim Online's start screen: getting started, keys, commands and help, drawn inside Neovim](docs/images/start-screen.png)

![LazyVim running in Vim Online: the snacks.nvim file explorer, a Lua file and the which-key leader menu](docs/images/lazyvim.png)

Drop in files or whole folders and save them back to disk (Chrome/Edge) or keep them in the browser.
Your session comes back when you return, your `.vimrc` / `init.lua` works with its plugins installed
for you, and it runs offline and can be installed as an app. Nothing to sign up for, and your files
never leave your browser.

> **Alpha:** file handling hasn't been stress-tested yet. Keep copies of files you care about.

The site's address opens an about page with a button to start the editor; once you've used the editor,
the page offers **Always start the editor** (or set `let g:vimonline_start_page = 'editor'`). The about page
is always at [usevim.online/about](https://usevim.online/about), and Back from the editor returns to it.

Found a bug, or a config or plugin that doesn't work? [Open an issue](https://github.com/priomsrb/vimonline/issues).
`:help vimonline` inside the editor covers everything below in more detail.

## Files

- **Drag files or folders** onto the editor (or the about page, which opens the editor with them), or use
  `:VimOnlineOpen` / `:VimOnlineOpenFolder`.
- **Chrome/Edge:** they stay linked to your disk (under `/disk/` in Neovim) and `:w` saves back to the
  original. After a reload, Chrome may ask for permission again: click **Reconnect** or run
  `:VimOnlineReconnect`.
- **Firefox/Safari:** files are copied into browser storage (`~/files/`) and `:w` saves there. Use
  `:VimOnlineDownload` to save a copy to your computer.
- Everything under `~` (your config, plugins, files saved in the browser) is kept between visits.
- `:VimOnlineSaveAs` saves the current buffer to a new file on your computer.
- Image files (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF) open as a picture, fitted to the window.
- If saved state breaks startup, open the page with `?fresh` to start without loading anything saved
  (nothing is saved during that visit either). For a broken config, `?safe` skips just the config.
- New to Vim? `usevim.online/?tutor` (the about page's **Try the Vim tutorial**) opens the editor
  with `:Tutor`.
- From your second visit on, Vim Online asks the browser to keep its storage when the disk runs low
  (Firefox asks you first), and tells you if browser storage gets nearly full.
- Vim Online runs in one tab or window at a time, so two can't overwrite each other's files. Opening a
  second one offers **Use it here**: the first one saves everything and stops.

## Your config

Click **Import** on the start screen (or run `:VimOnlineConfigImport`). The dialog gives you one
terminal command (for macOS, Windows or Linux) that copies your config to the clipboard: the whole
`~/.config/nvim`, or `~/.vimrc` and `~/.vim` if that's what you have. Paste it into the dialog; no
hunting for hidden folders in a file picker. You can also paste a single file's text, or drop your
`init.lua`, `.vimrc` or config folder onto the dialog.

<img src="docs/images/config-import.png" width="560" alt="The Import your config dialog: a terminal command to copy, and a box to paste its output into">

Choose **Apply and restart**; your previous config is kept as a `*.backup-<date>` copy.
The same dialog opens from `:VimOnlineConfigImport` on the about page, and the editor then starts with that config
straight away (no confirmation or restart). Windows configs work
too (`_vimrc`, `vimfiles/`); their CRLF line endings are converted to LF.

- `:VimOnlineConfig` edits it; `:VimOnlineConfigRemove` removes it (with a backup).
- If your config breaks startup, Vim Online offers **safe mode** (`?safe`): it starts without your
  config so you can fix it.

## Plugins

Plugins are downloaded from GitHub straight from your browser, with no git and no server in between.

![lazy.nvim installing LazyVim's plugins on the first visit, in Vim Online](docs/images/lazyvim-install.png)

- **lazy.nvim, packer, paq**: your plugin manager runs as usual. Vim Online stands in for `git`.
- **vim-plug and Vundle** are built in: `Plug`/`Plugin` lines, `:PlugInstall`, `:PlugUpdate`,
  `:PluginInstall` and the rest work as before. When you apply a config, its plugins are installed
  right away.
- **Pathogen and `pack/`** plugins load from the `.vim` folder you import.
- **Rate limit:** without a token, GitHub allows about 30 new plugins an hour. Set a token with
  `:VimOnlineGitHubToken` (it needs no permissions); it stays in your browser. Without one, plugins
  pinned in `lazy-lock.json` still install once the limit is used up; others may have to wait.
  Deployments with the refs Worker (see [worker/README.md](worker/README.md)) keep installing
  everything exactly; only commit messages are missing from lazy.nvim's log. The Worker also hands
  each plugin over as one archive, so a large config installs in seconds instead of minutes.
  `npm run dev` runs it for you.
- **What can't work:** anything that runs a program (`make`, compilers, `fzf`, language servers,
  `:TSInstall`), and plugins hosted outside GitHub. Downloads have no git history.
- `fd` and `rg` are built in (in Lua), so pickers (snacks.nvim's and telescope's Find File and
  Find Text) and grug-far's search and replace work. Terminals open, but there's no shell to run.
- This Neovim uses Lua 5.1 rather than LuaJIT. Vim Online fills in the LuaJIT features plugins usually
  need, including `goto continue` in loops, but other uses of `goto` and LuaJIT's ffi won't load.
- **Icons:** Nerd Font icons work without installing anything: if your fonts don't have them, they
  come from "Symbols Nerd Font Mono", downloaded once from jsDelivr (1.3 MB) after startup and kept
  for offline use. Powerline separators (, , …) are drawn to fill the whole cell, whatever the font.

## Sessions

Your windows, tabs, open files, cursor positions, command history, undo history and even unsaved
changes come back when you reopen the page. They're saved every few seconds and when the tab is hidden.
`:VimOnlineForgetSession` starts over.

## Keys the browser keeps

In a normal browser tab, Ctrl+W, Ctrl+T and Ctrl+N go to the browser. Vim Online gives you:

- **Alt+W / Alt+T / Alt+N** as stand-ins (change with `let g:vimonline_key_aliases = {...}`,
  or `{}` to turn them off).
- **F11** or `:VimOnlineFullscreen`: fullscreen with Keyboard Lock (Chrome/Edge), where every key
  reaches Neovim. Hold Esc to leave.
- **Install as an app** (Chrome/Edge): every key reaches Neovim without fullscreen.
- `:VimOnlineKeys` explains what applies right now.

In a normal tab, Ctrl+W makes the browser ask "Leave site?": choose Cancel (or Stay) and it goes to
Neovim as `<C-w>`, so the next key finishes the window command. Closing the tab any other way only asks
when something would be lost, and if a tab does close, reopen it: your session and unsaved changes come
back. `let g:vimonline_confirm_close = 1` makes it always ask in a normal tab, `0` never.

## Copy and paste

**Ctrl+C**, **Ctrl+X** and **Ctrl+V** (**Cmd** on macOS) use the system clipboard, depending on the mode:

- With a visual or select-mode selection, Ctrl+C copies it and Ctrl+X cuts it (like `"+y` / `"+d`).
  **Ctrl+Shift+C** copies too.
- Ctrl+V pastes in insert, command-line and terminal mode, and replaces a selection. Cmd+V also pastes
  in normal mode (after the cursor, like `"+p`). **Ctrl+Shift+V** always pastes.
- Otherwise the keys do what they do in Vim: Ctrl+C interrupts, Ctrl+V in normal mode starts a visual
  block. In insert mode, Ctrl+Q inserts the next key literally (what Ctrl+V does in Vim).

`let g:vimonline_clipboard_shortcuts = 0` leaves Ctrl/Cmd+C/X/V to Neovim (Ctrl+Shift+V still pastes).
The `+` and `*` registers always use the system clipboard, so `"+y` and `"+p` work either way.

`gx` (and `:Open`, `vim.ui.open()`) opens web links in a new browser tab.

## Smooth scrolling

Smooth scrolling is off by default, because it lags in some browsers. `let g:vimonline_smooth_scroll = 200`
(or `v:true`) turns it on: scrolling (`Ctrl-D`/`Ctrl-U`, `Ctrl-E`/`Ctrl-Y`, `j`/`k` at the edge, the mouse
wheel) then glides instead of jumping, taking that many ms. Only the picture moves; Neovim itself scrolls
instantly. Jumps longer than a screen (`Ctrl-F`, `G`, searches) don't animate.

## Scrollbars

Each window gets a thin scrollbar on its right edge that shows while it scrolls or when you point at it.
Drag it to scroll, or click above or below it to page up or down. `let g:vimonline_scrollbar = 0` hides them.

## Mouse

The pointer shows what's under it: resize arrows over window separators and statuslines (drag to resize),
an arrow over the tabline, number/sign columns, float borders, pictures and the command line. Hold **Cmd**
(**Ctrl** elsewhere) over a web link to get a hand, and click to open it in a new tab.
`let g:vimonline_mouse_cursors = 0` turns both off.

## Padding

There's a 6px margin left and right of the text (none above or below). It takes the background colour of
the cells next to it, so a statusline or cursorline runs out to the window edge; the few pixels left over
when the window isn't a whole number of characters do the same.
Change it with `g:vimonline_padding`, in px: a number sets every side (`0` removes it), and a dict sets
some sides, e.g. `let g:vimonline_padding = {'top': 4, 'bottom': 4}` (the others keep their defaults).
`let g:vimonline_padding_follow_cells = 0` paints it in your colorscheme's background instead.
Both take effect as soon as you assign them.

## Font

Set the font and size with `guifont`, as in other Neovim GUIs: `set guifont=Cascadia\ Code,Consolas:h12`.
Names are tried in order (write spaces as `\ ` or `_`), the size is in points, and fonts must be installed on
your computer. `linespace` adds px between lines.

**Ctrl +** / **Ctrl -** (**Cmd** on macOS), Ctrl + mouse wheel and trackpad pinch change the size, and
**Ctrl 0** goes back to the size your config sets. The zoom is kept across reloads in this browser, and
`:set guifont?` shows it. `let g:vimonline_zoom_keys = 0` leaves those keys to Neovim and the browser.

<img src="docs/images/mobile.png" width="400" alt="Vim Online on an Android phone: a short JavaScript file, with the Esc, Ctrl, Tab and symbol keys in a row at the bottom">

On phones and tablets a row of extra keys sits above the on-screen keyboard: **Esc**, **Ctrl**, **Tab** and
the symbols phone keyboards hide. Tap **Ctrl** and the next key gets Ctrl (Ctrl, w is `<C-w>`); double-tap
it to keep it on until you tap it again. `let g:vimonline_mobile_keys = 1` shows the row everywhere, `0`
never (the default, `'auto'`, shows it on touch devices until a hardware keyboard's Esc or Ctrl is used).
Drag with one finger to scroll the window under it (sideways too, with `nowrap`); tap to move the cursor;
long-press to select a word, or long-press and drag to select more (then Copy, Cut or Paste; long-press a selection to get them again); pinch to
change the font size. With a physical keyboard on Android, Back is Esc (Samsung's keyboards send Esc as Back).

## Install and offline

- **Install** (Chrome/Edge) with `:VimOnlineInstall`, the **install** link in the `:VimOnlineKeys` hint,
  or the browser's own install icon. It's never required. The app window gets every key, and you can
  open text files with it from your file manager ("Open with Vim Online"); they stay linked to disk.
- **Offline:** the first visit downloads about 3.5 MB to start. The rest of Neovim's runtime files (syntax,
  help, …, about 6 MB) are fetched as they're used and in the background, then everything is cached and
  starts without a network connection. Plugin downloads still need one.

## Run it

Requires Node.js 20.19+ (or 22.12+).

```sh
npm install
npm run dev      # http://localhost:5173
```

`npm run build` writes a static site to `dist/`. Neovim needs SharedArrayBuffer, so the page must be
served with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`npm run preview` serves `dist/` with them. On a host that can't set headers (GitHub Pages, for
one), the service worker adds them: the first visit reloads once by itself. The service worker only
runs in production builds, not in `npm run dev`.

The first `npm run dev`/`build` downloads the Neovim nightly wasm build that `nvim.lock.json` pins (about
8 MB) into `.nvim/`, and repackages it into `public/nvim/` for a smaller download
([docs/download-size.md](docs/download-size.md)). `npm run nvim:update` pins the newest nightly.

Deploying (Cloudflare, by hand: `npm run deploy`) is described in [docs/deploy.md](docs/deploy.md).

`node scripts/make-icons.mjs` redraws the icons in `public/icons/`, and `node scripts/make-readme-images.mjs`
(with `npm run dev` running) redraws this README's screenshots in `docs/images/`.

To work on Vim Online (tests, a GitHub token for them, conventions), see [CONTRIBUTING.md](CONTRIBUTING.md).

## Privacy

There's no account and no server holding your data: files, config, session and GitHub token stay in
your browser. Plugin and config downloads go straight from your browser to GitHub and jsDelivr. A
deployment's refs Worker ([worker/README.md](worker/README.md)) sees only the names of the public
repositories it looks up (and your IP address). The GitHub token is only sent to api.github.com. The
Nerd Font icons are downloaded once from jsDelivr.

## License

[MIT](LICENSE). The Neovim build that Vim Online downloads and serves is Neovim's own, under the
[Apache 2.0 and Vim licenses](public/licenses/neovim.txt), and it includes libraries under their own
licenses. [public/licenses/README.txt](public/licenses/README.txt) lists everything the site serves
(also at `/licenses/README.txt` on the site).
