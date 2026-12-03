// ?bare (dev only): Neovim's official wasm build as downloaded, without Vim Online's changes, to check
// regressions and performance against. The worker loads .nvim/ unchanged (scripts/vite-stock-nvim.ts),
// the filesystem starts blank, and none of our Lua runs. The page keeps only what Neovim can't run
// without: the stdin ring and RPC (client.ts), the grid renderer (smooth scrolling off), key input and
// resizing. No mouse, clipboard, storage, sessions or service worker.

import { NvimClient } from './nvim/client';
import { GridRenderer } from './ui/renderer';
import { escapeInput, translateKey } from './ui/keys';

export async function startBare(root: HTMLElement, statusEl: HTMLElement): Promise<void> {
  const status = (text: string | null, isError = false) => {
    statusEl.hidden = text === null;
    statusEl.textContent = text ?? '';
    statusEl.classList.toggle('error', isError);
  };
  status('Starting bare Neovim…');
  document.title = 'Neovim (bare)';
  root.classList.add('editor');
  for (const side of ['top', 'right', 'bottom', 'left']) root.style.setProperty(`--editor-pad-${side}`, '0px');

  const canvas = document.createElement('canvas');
  canvas.className = 'editor-canvas';
  const renderer = new GridRenderer(canvas);
  renderer.setSmoothScroll(0);
  const input = document.createElement('textarea');
  input.className = 'editor-input';
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocomplete', 'off');
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Neovim editor');
  root.append(canvas, input);

  const nvim = new NvimClient(['nvim', '--embed'], [], `${location.origin}/__nvim-stock/`);
  nvim.onExit = (code) => status(`Neovim exited (code ${code}). Reload the page to start again.`);
  renderer.onTitle = (t) => (document.title = t || 'Neovim (bare)');
  renderer.onDefaultColors = (fg, bg) => {
    document.documentElement.style.setProperty('--editor-fg', fg);
    document.documentElement.style.setProperty('--editor-bg', bg);
  };
  const placeInput = () => {
    const { x, y } = renderer.cursorPosition();
    input.style.transform = `translate(${x}px, ${y}px)`;
    input.style.height = `${renderer.cellHeight}px`;
  };
  nvim.on('redraw', (batches) => {
    renderer.redraw(batches);
    placeInput();
  });

  const send = (keys: string) => nvim.request('nvim_input', [keys]).catch((e) => console.error('nvim_input', e));
  let attached = false;
  input.addEventListener('keydown', (e) => {
    const keys = translateKey(e);
    if (keys === null) return;
    e.preventDefault();
    if (attached) void send(keys);
  });
  // IME commits and on-screen keyboards.
  input.addEventListener('compositionend', (e) => {
    if (e.data && attached) void send(escapeInput(e.data));
    input.value = '';
  });
  input.addEventListener('input', (e) => {
    const ev = e as InputEvent;
    if (ev.isComposing) return;
    if (ev.inputType === 'insertText' && ev.data && attached) void send(escapeInput(ev.data));
    input.value = '';
  });
  root.addEventListener('mousedown', (e) => {
    e.preventDefault();
    input.focus({ preventScroll: true });
  });
  input.addEventListener('focus', () => renderer.setFocused(true));
  input.addEventListener('blur', () => renderer.setFocused(false));

  const fit = () => renderer.fit(root.clientWidth, root.clientHeight);
  new ResizeObserver(() => {
    if (!attached) return;
    const { cols, rows } = fit();
    if (cols !== renderer.cols || rows !== renderer.rows) nvim.request('nvim_ui_try_resize', [cols, rows]).catch(() => {});
  }).observe(root);

  const focus = () => input.focus({ preventScroll: true });
  // Same shape as the normal page's, for devtools and tests (tests/helpers.ts).
  Object.assign(window, { editor: { nvim, renderer, focus } });

  await nvim.started;
  const { cols, rows } = fit();
  await nvim.request('nvim_ui_attach', [cols, rows, { rgb: true, ext_linegrid: true }]);
  attached = true;
  status(null);
  focus();
}
