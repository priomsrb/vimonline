// Wires a Neovim instance to the page: rendering, keyboard/IME, mouse, paste, clipboard, resize.

import { NvimClient } from './nvim/client';
import { GridRenderer } from './ui/renderer';
import { escapeInput, translateKey } from './ui/keys';

const CLIPBOARD_LUA = `
local chan = ...
local function copy(lines, regtype)
  vim.rpcnotify(chan, 'vimanywhere_clipboard_copy', lines, regtype)
end
local function paste()
  return vim.rpcrequest(chan, 'vimanywhere_clipboard_paste')
end
vim.g.clipboard = {
  name = 'browser',
  copy = { ['+'] = copy, ['*'] = copy },
  paste = { ['+'] = paste, ['*'] = paste },
  cache_enabled = 0,
}
`;

export interface EditorOptions {
  /** Called with a short human-readable status while starting up; null when ready. */
  onStatus?: (status: string | null) => void;
}

export class Editor {
  readonly nvim: NvimClient;
  readonly renderer: GridRenderer;
  private readonly root: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private attached = false;
  /** Last text copied from Neovim; fallback when the Clipboard API can't be read. */
  private lastCopied: { lines: string[]; regtype: string } = { lines: [''], regtype: 'v' };

  constructor(root: HTMLElement, private readonly opts: EditorOptions = {}) {
    this.root = root;
    root.classList.add('editor');

    const canvas = document.createElement('canvas');
    canvas.className = 'editor-canvas';
    root.append(canvas);
    this.renderer = new GridRenderer(canvas);

    // Hidden textarea: receives focus, keyboard, IME composition and paste events.
    this.input = document.createElement('textarea');
    this.input.className = 'editor-input';
    this.input.setAttribute('autocapitalize', 'off');
    this.input.setAttribute('autocomplete', 'off');
    this.input.setAttribute('autocorrect', 'off');
    this.input.spellcheck = false;
    this.input.setAttribute('aria-label', 'Neovim editor');
    root.append(this.input);

    this.nvim = new NvimClient(['nvim', '--embed']);
    this.nvim.on('redraw', (batches) => {
      this.renderer.redraw(batches);
      this.placeInput();
    });
    this.nvim.onExit = (code) => this.status(`Neovim exited (code ${code}). Reload the page to start again.`);
    this.renderer.onTitle = (t) => (document.title = t || 'VimAnywhere');
    this.renderer.onDefaultColors = (fg, bg) => {
      root.style.setProperty('--editor-fg', fg);
      root.style.setProperty('--editor-bg', bg);
    };

    this.bindKeyboard();
    this.bindMouse(canvas);
    this.bindClipboard();
    new ResizeObserver(() => this.resize()).observe(root);
  }

  async start(): Promise<void> {
    this.status('Starting Neovim…');
    const { cols, rows } = this.renderer.fit(this.root.clientWidth, this.root.clientHeight);
    const [channel] = await this.nvim.request<[number, unknown]>('nvim_get_api_info');
    await this.nvim.request('nvim_exec_lua', [CLIPBOARD_LUA, [channel]]);
    await this.nvim.request('nvim_ui_attach', [cols, rows, { rgb: true, ext_linegrid: true }]);
    this.attached = true;
    this.resize();
    this.status(null);
    this.focus();
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
  }

  private status(s: string | null): void {
    this.opts.onStatus?.(s);
  }

  private resize(): void {
    if (!this.attached) return;
    const { cols, rows } = this.renderer.fit(this.root.clientWidth, this.root.clientHeight);
    if (cols !== this.renderer.cols || rows !== this.renderer.rows) {
      this.nvim.request('nvim_ui_try_resize', [cols, rows]).catch(() => {});
    }
  }

  private send(keys: string): void {
    this.nvim.request('nvim_input', [keys]).catch((e) => console.error('nvim_input', e));
  }

  /** Keep the hidden textarea at the cursor so IME candidate windows appear in the right place. */
  private placeInput(): void {
    const { x, y } = this.renderer.cursorPosition();
    this.input.style.transform = `translate(${x}px, ${y}px)`;
    this.input.style.height = `${this.renderer.cellHeight}px`;
  }

  private bindKeyboard(): void {
    const input = this.input;
    input.addEventListener('keydown', (e) => {
      // Let the browser turn these into a paste event.
      const k = e.key.toLowerCase();
      if ((e.ctrlKey && e.shiftKey && k === 'v') || (e.metaKey && !e.ctrlKey && k === 'v')) return;
      const keys = translateKey(e);
      if (keys === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.send(keys);
    });
    // Text that didn't come through keydown: IME commits and dead-key compositions.
    input.addEventListener('compositionend', (e) => {
      if (e.data) this.send(escapeInput(e.data));
      input.value = '';
    });
    input.addEventListener('input', (e) => {
      const ev = e as InputEvent;
      if (ev.isComposing) return;
      if (ev.inputType === 'insertText' && ev.data) this.send(escapeInput(ev.data));
      input.value = '';
    });
    input.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain');
      if (text) this.nvim.request('nvim_paste', [text, true, -1]).catch((err) => console.error('paste', err));
    });
    input.addEventListener('focus', () => {
      this.renderer.setFocused(true);
      if (this.attached) this.nvim.request('nvim_ui_set_focus', [true]).catch(() => {});
    });
    input.addEventListener('blur', () => {
      this.renderer.setFocused(false);
      if (this.attached) this.nvim.request('nvim_ui_set_focus', [false]).catch(() => {});
    });
  }

  private bindMouse(canvas: HTMLCanvasElement): void {
    const buttons = ['left', 'middle', 'right'];
    let dragButton: string | null = null;
    let lastCell = '';
    const mods = (e: MouseEvent) => `${e.ctrlKey ? 'C' : ''}${e.altKey ? 'A' : ''}${e.shiftKey ? 'S' : ''}${e.metaKey ? 'D' : ''}`;
    const cell = (e: MouseEvent) => {
      const r = canvas.getBoundingClientRect();
      return this.renderer.cellAt(e.clientX - r.left, e.clientY - r.top);
    };
    const mouse = (button: string, action: string, e: MouseEvent) => {
      if (!this.attached) return;
      const { row, col } = cell(e);
      this.nvim.request('nvim_input_mouse', [button, action, mods(e), 0, row, col]).catch(() => {});
    };

    canvas.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.focus();
      const b = buttons[e.button];
      if (!b) return;
      dragButton = b;
      lastCell = JSON.stringify(cell(e));
      mouse(b, 'press', e);
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragButton) return;
      const c = JSON.stringify(cell(e));
      if (c === lastCell) return;
      lastCell = c;
      mouse(dragButton, 'drag', e);
    });
    window.addEventListener('mouseup', (e) => {
      if (!dragButton) return;
      mouse(dragButton, 'release', e);
      dragButton = null;
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    let wheelAccum = 0;
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const step = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * this.renderer.cellHeight : e.deltaY;
      wheelAccum += step;
      const lines = Math.trunc(wheelAccum / this.renderer.cellHeight);
      if (!lines) return;
      wheelAccum -= lines * this.renderer.cellHeight;
      for (let i = 0; i < Math.min(Math.abs(lines), 10); i++) mouse('wheel', lines > 0 ? 'down' : 'up', e);
    }, { passive: false });
  }

  private bindClipboard(): void {
    this.nvim.on('vimanywhere_clipboard_copy', ([lines, regtype]) => {
      this.lastCopied = { lines: lines as string[], regtype: regtype as string };
      navigator.clipboard?.writeText((lines as string[]).join('\n')).catch((e) => {
        console.warn('Clipboard write failed; text kept inside the editor only.', e);
      });
    });
    this.nvim.handle('vimanywhere_clipboard_paste', async () => {
      try {
        const text = await navigator.clipboard.readText();
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        if (text === this.lastCopied.lines.join('\n')) return [this.lastCopied.lines, this.lastCopied.regtype];
        return [lines, text.endsWith('\n') ? 'V' : 'v'];
      } catch {
        return [this.lastCopied.lines, this.lastCopied.regtype];
      }
    });
  }
}
