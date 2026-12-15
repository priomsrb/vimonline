// Wires a Neovim instance to the page: rendering, keyboard/IME, mouse, paste, clipboard, resize.

import { NvimClient } from './nvim/client';
import type { PreloadEntry } from './nvim/shared';
import BOOTSTRAP_LUA from './nvim/bootstrap.lua?raw';
import HELP_TXT from './nvim/vimonline.txt?raw';
import SESSION_LUA from './nvim/session.lua?raw';
import PLUGINS_LUA from './nvim/plugins.lua?raw';
import SEARCH_LUA from './nvim/search.lua?raw';
import GOTO_LUA from './nvim/goto.lua?raw';
import NET_LUA from './nvim/net.lua?raw';
import IMAGE_LUA from './nvim/image.lua?raw';
import INTRO_LUA from './nvim/intro.lua?raw';
import { serveFetch } from './files/fetch-url';
import PLUG_VIM from './nvim/plug.vim?raw';
import { GridRenderer } from './ui/renderer';
import { loadSymbolsFont } from './ui/symbols-font';
import { PaddingFrame } from './ui/padding-frame';
import { Scrollbars, type WinScroll } from './ui/scrollbars';
import { hitTest, type Hit, type MouseLayout } from './ui/mouse-cursor';
import { FontZoom, fontSettings, parseGuifont } from './ui/font';
import { escapeInput, translateKey } from './ui/keys';
import { Shortcuts, keyboardLockSupported } from './browser/shortcuts';
import { MobileKeys } from './ui/mobile-keys';
import { TouchGestures, type Cell } from './ui/touch';
import { TouchMenu } from './ui/touch-menu';
import { BackAsEscape } from './browser/back-as-escape';
import { loadLastScreen, saveLastScreen } from './storage/last-screen';
import { diskAccessSupported } from './storage/disk-links';

/** Smooth-scroll settle time (ms) for g:vimonline_smooth_scroll = v:true. It's off by default: it lags in some browsers. */
const SMOOTH_SCROLL_MS = 200;
interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
const SIDES = ['top', 'right', 'bottom', 'left'] as const;
/** macOS zooms with Cmd, everything else with Ctrl. */
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** Cmd (macOS) or Ctrl (elsewhere) held: links under the mouse are clickable. */
const isLinkKey = (e: MouseEvent | KeyboardEvent) => (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
/**
 * Show Neovim's screen at the latest this long after the UI attached, even if VimEnter hasn't come
 * (a config waiting at a prompt, or downloading plugins).
 */
const SNAPSHOT_MAX_MS = 1500;
/** Default space (CSS px) between the window edge and the grid; g:vimonline_padding overrides it. */
const PADDING: Padding = { top: 0, right: 6, bottom: 0, left: 6 };

/** g:vimonline_padding: a number (every side) or a dict of sides; missing/invalid sides keep the default. */
function parsePadding(value: unknown): Padding {
  const valid = (v: unknown): v is number => typeof v === 'number' && v >= 0;
  if (valid(value)) return { top: value, right: value, bottom: value, left: value };
  const p = { ...PADDING };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const side of SIDES) {
      const v = (value as Record<string, unknown>)[side];
      if (valid(v)) p[side] = v;
    }
  }
  return p;
}

export interface EditorOptions {
  /** Called with a short human-readable status while starting up; null when ready. */
  onStatus?: (status: string | null) => void;
  /** Called for :VimOnline* commands that need page UI. */
  onCommand?: (name: string) => void;
  /** Files to place in Neovim's filesystem before it starts. */
  preload?: PreloadEntry[];
  /** Save and restore the editing session (off in ?fresh mode). */
  session?: boolean;
  /** Don't reopen the last session's windows and files; unsaved changes come back as hidden buffers. */
  emptySession?: boolean;
  /** Disk-link mounts that still need permission; their files open read-only. */
  pendingMounts?: string[];
  /** Show the last session's screen until Neovim has drawn its own (off in ?fresh mode). */
  restoreScreen?: boolean;
  /** Extra Neovim command-line arguments (e.g. ['-u', 'NORC'] for safe mode). */
  extraArgs?: string[];
  /** Show Vim Online's start screen when Neovim starts empty without a config (intro.lua). */
  intro?: boolean;
}

export class Editor {
  readonly nvim: NvimClient;
  readonly renderer: GridRenderer;
  /** Paints the padding in the edge cells' colours (g:vimonline_padding_follow_cells). */
  private readonly frame = new PaddingFrame();
  /** Overlay scrollbar per window (g:vimonline_scrollbar = 0 hides them). */
  private readonly scrollbars: Scrollbars;
  /** Scrolls the grid under the pointer (canvas and scrollbars). */
  private wheel: (e: WheelEvent) => void = () => {};
  readonly shortcuts = new Shortcuts();
  /** Ctrl+W nearly closed the tab and the user stayed (it went to Neovim as <C-w>). */
  onCtrlWKept: () => void = () => {};
  private readonly root: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private attached = false;
  /**
   * Neovim's screen is up: the user's config has loaded and the session is restored (or it took
   * too long). Until then the last session's screen may be showing, and input waits in `queued`.
   */
  private live = false;
  private markRunning!: () => void;
  /**
   * Resolves once Neovim answers its first request: downloaded, compiled and running. Anything that
   * times Neovim's own startup (config, plugins) should count from here, not from page load.
   */
  readonly running = new Promise<void>((resolve) => { this.markRunning = resolve; });
  private readonly queued: (() => void)[] = [];
  private vimEntered = false;
  private liveTimer = 0;
  /** The last session's screen is showing (see restoreScreen). */
  showingSnapshot = false;
  private padding = PADDING;
  private guifont = '';
  /** Neovim's built-in 'guifont' (DejaVu Sans Mono,…), which we treat as unset so our default font shows. */
  private nvimDefaultGuifont: unknown = null;
  private linespace = 0;
  /** Grid size last asked of Neovim. Its grid_resize can arrive after the next font change, so the
   *  renderer's size can be stale: compare against this instead. */
  private requested = { cols: 0, rows: 0 };
  private readonly zoom: FontZoom;
  /** Ctrl/Cmd +/-/0 and Ctrl+wheel change the font size (g:vimonline_zoom_keys = 0 turns them off). */
  private zoomKeys = true;
  /** Last text copied from Neovim; fallback when the Clipboard API can't be read. */
  private lastCopied: { lines: string[]; regtype: string } = { lines: [''], regtype: 'v' };
  /** Ctrl/Cmd+C/X/V copy, cut and paste (g:vimonline_clipboard_shortcuts = 0 leaves them to Neovim). */
  private clipboardShortcuts = true;
  /** Mouse cursor per cell and Cmd/Ctrl+click on links (g:vimonline_mouse_cursors = 0 turns them off). */
  private mouseCursors = true;
  private mouseLayout: MouseLayout | null = null;
  /** Where the mouse is over the grid (CSS px from the canvas's corner), and whether the key that
   *  makes links clickable is held. */
  private hover: { x: number; y: number } | null = null;
  private linkKey = false;
  private dragging = false;
  /** Set while a copy shortcut waits for Neovim's text: hands it to the clipboard write already started. */
  private pendingCopy: ((text: string) => void) | null = null;
  /** Extra keys row on touch devices (g:vimonline_mobile_keys). */
  private readonly mobileKeys: MobileKeys;
  /** The IME composition was cut short to send a key with the sticky Ctrl: its compositionend is stale. */
  private dropComposition = false;
  /** The last keydown came from an on-screen keyboard (Android's say 'Unidentified'; desktop IMEs 'Process'). */
  private screenKeyboard = false;
  /**
   * What of the current composition has been sent, when it's sent as it's typed (on-screen keyboards, which
   * compose every word until a space: Samsung's); null when only its end is sent (desktop IMEs, dead keys).
   */
  private composed: string | null = null;
  /** An Android on-screen keyboard (or one handling a physical keyboard, like Samsung's) has sent keys. */
  private androidKeyboard = false;
  /** Samsung's tablet keyboards send Esc as Back. */
  private readonly backAsEscape = new BackAsEscape(() => this.whenLive(() => this.send('<Esc>')));
  /** Copy / Cut / Paste for a touch selection. */
  private readonly touchMenu = new TouchMenu();

  constructor(root: HTMLElement, private readonly opts: EditorOptions = {}) {
    this.root = root;
    root.classList.add('editor');

    const canvas = document.createElement('canvas');
    canvas.className = 'editor-canvas';
    root.append(this.frame.canvas, canvas);
    this.renderer = new GridRenderer(canvas);
    this.renderer.onPainted = () => {
      this.updateFrame();
      this.updateMouseCursor();
    };
    this.scrollbars = new Scrollbars({
      scrollTo: (win, top) => this.scrollbarCall('scroll_to', win, top),
      page: (win, dir) => this.scrollbarCall('page', win, dir),
      wheel: (e) => this.wheel(e),
      focus: () => this.focus(),
    });
    root.append(this.scrollbars.layer);

    // Hidden textarea: receives focus, keyboard, IME composition and paste events.
    this.input = document.createElement('textarea');
    this.input.className = 'editor-input';
    this.input.setAttribute('autocapitalize', 'off');
    this.input.setAttribute('autocomplete', 'off');
    this.input.setAttribute('autocorrect', 'off');
    this.input.spellcheck = false;
    this.input.setAttribute('aria-label', 'Neovim editor');
    root.append(this.input);

    // Before the last screen is painted: the row takes space at the bottom.
    this.mobileKeys = new MobileKeys({
      send: (keys) => {
        this.touchMenu.hide();
        this.whenLive(() => this.send(this.shortcuts.rewrite(keys)));
      },
      onToggle: () => this.resize(),
    });
    root.after(this.mobileKeys.bar);
    document.body.append(this.touchMenu.el);
    // Anything else done in the editor closes the menu.
    root.addEventListener('pointerdown', () => this.touchMenu.hide(), { capture: true });
    root.addEventListener('wheel', () => this.touchMenu.hide(), { capture: true, passive: true });
    window.addEventListener('resize', () => this.touchMenu.hide());

    this.nvim = new NvimClient(['nvim', '--embed', ...(opts.extraArgs ?? [])], opts.preload);
    this.nvim.on('redraw', (batches) => {
      this.renderer.redraw(batches);
      this.placeInput();
      // The first screen after VimEnter has the session restored: show it, and send what was typed.
      if (!this.live && this.vimEntered && (batches as unknown[][]).some((b) => b[0] === 'flush')) this.goLive();
    });
    this.nvim.on('vimonline_ready', () => (this.vimEntered = true));
    this.nvim.onExit = (code) => this.status(`Neovim exited (code ${code}). Reload the page to start again.`);
    this.renderer.onTitle = (t) => (document.title = t || 'Vim Online');
    // On the document, not just the editor: the page's background follows too (index.html sets it
    // from the saved screen before anything loads).
    this.renderer.onDefaultColors = (fg, bg) => {
      document.documentElement.style.setProperty('--editor-fg', fg);
      document.documentElement.style.setProperty('--editor-bg', bg);
    };

    this.zoom = new FontZoom((value) => {
      this.nvim.request('nvim_set_option_value', ['guifont', value, {}]).catch((e) => console.warn('guifont', e));
    });
    this.renderer.onOption = (name, value) => {
      if (name === 'guifont') {
        this.guifont = typeof value === 'string' && value !== this.nvimDefaultGuifont ? value : '';
        this.applyFont();
        this.zoom.update(this.guifont);
      } else if (name === 'linespace') {
        this.linespace = typeof value === 'number' ? value : 0;
        this.applyFont();
      }
    };
    this.nvim.on('vimonline_zoom_keys', ([on]) => (this.zoomKeys = on !== 0 && on !== false));
    this.nvim.on('vimonline_mobile_keys', ([value]) => this.mobileKeys.setSetting(value));
    this.nvim.on('vimonline_mouse_cursors', ([on]) => {
      this.mouseCursors = on !== 0 && on !== false;
      this.updateMouseCursor();
    });
    this.nvim.on('vimonline_mouse_layout', ([layout]) => {
      this.mouseLayout = layout as MouseLayout;
      this.updateMouseCursor();
    });
    this.nvim.on('vimonline_clipboard_shortcuts', ([on]) => (this.clipboardShortcuts = on !== 0 && on !== false));

    this.nvim.on('vimonline_modified', ([n, unrecoverable]) =>
      this.shortcuts.setModifiedBuffers(n as number, (unrecoverable as number | undefined) ?? 0));
    this.nvim.on('vimonline_confirm_close', ([value]) => this.shortcuts.setConfirmClose(value));
    this.shortcuts.onCancelledCtrlW = () => this.whenLive(() => {
      this.send('<C-w>');
      this.focus();
      this.onCtrlWKept();
    });
    this.nvim.on('vimonline_key_aliases', ([table]) => this.shortcuts.setAliases(table));
    const applySmooth = (s: unknown) => {
      const ms = typeof s === 'number' ? s : s === true ? SMOOTH_SCROLL_MS : 0;
      this.renderer.setSmoothScroll(ms);
      this.scrollbars.setTransition(ms);
    };
    applySmooth(null);
    this.nvim.on('vimonline_smooth_scroll', ([value]) => applySmooth(value));
    this.setPadding(PADDING);
    this.nvim.on('vimonline_padding', ([value]) => this.setPadding(parsePadding(value)));
    this.nvim.on('vimonline_padding_follow_cells', ([on]) => {
      this.frame.setEnabled(on !== 0 && on !== false);
      this.updateFrame();
    });
    this.nvim.on('vimonline_scrolled', ([row, col, height, width]) => {
      const [top, left] = [row as number, col as number];
      this.renderer.scrollHint({ top, left, bot: top + (height as number), right: left + (width as number) });
    });
    this.nvim.on('vimonline_scrollbars', ([wins]) => this.scrollbars.update(wins as WinScroll[]));
    this.nvim.on('vimonline_image', ([id, data, type]) => void this.showImage(id as number, data as string, type as string));
    this.nvim.on('vimonline_image_drop', ([id]) => this.renderer.setImage(id as number, null));
    this.nvim.on('vimonline_command', ([name]) => {
      if (name === 'fullscreen') this.toggleFullscreen();
      else this.opts.onCommand?.(name as string);
    });
    // vim.ui.open (gx, :Open, start screen links): true unless the browser blocked the tab. Comes
    // straight from a key or click, so it still counts as the user's action.
    this.nvim.handle('vimonline_open_url', ([url]) => {
      if (typeof url !== 'string' || !/^(https?:\/\/|mailto:)/i.test(url)) return false;
      const w = window.open(url, '_blank');
      if (w) w.opener = null;
      return !!w;
    });
    this.shortcuts.onModeChange(() => this.focus());

    this.bindKeyboard();
    this.bindMouse(canvas);
    this.bindClipboard();
    serveFetch(this.nvim);
    new ResizeObserver(() => this.resize()).observe(root);
    this.watchPixelRatio();
    if (opts.restoreScreen) this.restoreScreen();
    // Focused already, so keys typed while Neovim starts are kept (sent once it's live).
    this.focus();
  }

  /** devicePixelRatio can change with no resize (the window moved to a display with another ratio):
   *  re-measure, or the canvas stays drawn at the old ratio. */
  private watchPixelRatio(): void {
    const watch = () => {
      const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener('change', () => {
        this.fit(); // re-measures and reallocates the canvas at the new ratio
        this.resize();
        watch();
      }, { once: true });
    };
    watch();
  }

  /** Paint the screen saved when the page was last left, until Neovim has drawn its own. */
  private restoreScreen(): void {
    const saved = loadLastScreen();
    if (!saved) return;
    this.guifont = saved.guifont;
    this.linespace = saved.linespace;
    this.renderer.setFont(fontSettings(parseGuifont(this.guifont), this.linespace));
    this.setPadding(saved.padding);
    this.frame.setEnabled(saved.followCells);
    const { cols, rows } = this.fit();
    this.renderer.restore(saved.screen, cols, rows);
    this.placeInput();
    document.title = saved.title || 'Vim Online';
    this.renderer.hold();
    this.showingSnapshot = true;
  }

  /** Save what's on screen for the next load to show right away (see restoreScreen). */
  saveScreen(): void {
    if (!this.live) return;
    saveLastScreen({
      screen: this.renderer.snapshot(),
      guifont: this.guifont,
      linespace: this.linespace,
      padding: this.padding,
      followCells: this.frame.isEnabled,
      title: document.title,
    });
  }

  /** Show Neovim's screen and send the input that waited for it. */
  private goLive(): void {
    if (this.live) return;
    this.live = true;
    clearTimeout(this.liveTimer);
    this.showingSnapshot = false;
    this.renderer.release();
    this.updateFrame();
    for (const fn of this.queued.splice(0)) fn();
    // Nerd Font icons: after startup, so they don't compete with Neovim's own download.
    void loadSymbolsFont().then((ok) => { if (ok) this.renderer.fontsLoaded(); });
  }

  /** Run now if Neovim's screen is up, otherwise once it is. */
  private whenLive(fn: () => void): void {
    if (this.live) fn();
    else this.queued.push(fn);
  }

  async start(): Promise<void> {
    if (!this.showingSnapshot) this.status('Starting Neovim…');
    const { cols, rows } = this.fit();
    const [channel] = await this.nvim.request<[number, unknown]>('nvim_get_api_info');
    this.markRunning();
    const info = await this.nvim.request<{ default?: unknown }>('nvim_get_option_info2', ['guifont', {}]).catch(() => null);
    this.nvimDefaultGuifont = info?.default ?? null;
    await this.nvim.lua(BOOTSTRAP_LUA, [channel, HELP_TXT]);
    // Programs (git) and plugin managers, before the user's config can start any.
    await this.nvim.lua(PLUGINS_LUA, [channel, PLUG_VIM, SEARCH_LUA, GOTO_LUA]);
    // URLs (:e https://…, vim.net.request), downloaded by the page.
    await this.nvim.lua(NET_LUA, [channel]);
    // Image files shown as pictures; before the session restores, which may open some.
    await this.nvim.lua(IMAGE_LUA, [channel]);
    // Before attaching: Neovim loads the user's config and plugins once a UI attaches, and the
    // session is restored on VimEnter after that.
    if (this.opts.session !== false) {
      await this.nvim.lua(SESSION_LUA, [{
        pending_mounts: this.opts.pendingMounts ?? [],
        empty: this.opts.emptySession ?? false,
      }]);
    }
    // After session.lua: its VimEnter (the restore) runs first, so the start screen knows what's open.
    await this.nvim.lua(INTRO_LUA, [{
      auto: this.opts.intro ?? false,
      mac: IS_MAC,
      keyboard_lock: keyboardLockSupported,
      disk_access: diskAccessSupported,
      // Only Chromium browsers can install it (keyboardLockSupported stands for those, as in main.ts's installApp).
      installable: keyboardLockSupported && this.shortcuts.mode !== 'app',
      site: new URL(import.meta.env.BASE_URL, location.href).href,
    }]);
    // ext_hlstate: highlight group names, which say which cells are images (renderer.ts).
    await this.nvim.request('nvim_ui_attach', [cols, rows, { rgb: true, ext_linegrid: true, ext_hlstate: true }]);
    this.requested = { cols, rows };
    this.attached = true;
    this.liveTimer = window.setTimeout(() => this.goLive(), SNAPSHOT_MAX_MS);
    this.resize();
    this.status(null);
    this.focus();
  }

  /** The extra keys row for touch devices is showing. */
  get mobileKeysVisible(): boolean {
    return this.mobileKeys.visible;
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
  }

  /** Save the session now (e.g. the tab is being hidden or closed). */
  async saveSession(): Promise<void> {
    if (!this.attached || this.opts.session === false) return;
    await this.nvim.lua('if VimOnline and VimOnline.session then VimOnline.session.save(true) end');
  }

  /** Show a message in Neovim's message area. */
  /**
   * Tell the user something, through vim.notify (bootstrap.lua's VimOnline.notify, which waits
   * until startup has settled: an echo during startup can stop at a "Press ENTER" prompt).
   */
  message(text: string, error = false): void {
    const echo = () =>
      this.nvim.request('nvim_echo', [[[text, error ? 'ErrorMsg' : 'Normal']], true, {}]).catch(() => {});
    this.nvim
      .request('nvim_exec_lua', [
        'if not (VimOnline and VimOnline.notify) then return false end VimOnline.notify(...) return true',
        [text, error ? 4 : 2],
      ])
      .then((ok) => { if (!ok) void echo(); }, echo);
  }

  toggleFullscreen(): void {
    this.shortcuts.toggleFullscreen().catch((e) => {
      console.warn('Fullscreen failed', e);
      this.nvim.request('nvim_echo', [[[`Fullscreen failed: ${e?.message ?? e}`, 'ErrorMsg']], true, {}]).catch(() => {});
    });
  }

  private status(s: string | null): void {
    this.opts.onStatus?.(s);
  }

  /** Space around the grid, in CSS px. */
  private setPadding(p: Padding): void {
    this.padding = p;
    for (const side of SIDES) this.root.style.setProperty(`--editor-pad-${side}`, `${p[side]}px`);
    this.resize();
  }

  private updateFrame(): void {
    if (this.renderer.holding) return; // the snapshot's frame stays until Neovim's screen shows
    const r = this.renderer;
    this.scrollbars.setCellSize(r.cellWidth, r.cellHeight);
    this.frame.update(r.edgeColors(), {
      width: this.root.clientWidth,
      height: this.root.clientHeight,
      left: this.padding.left,
      top: this.padding.top,
      cellWidth: r.cellWidth,
      cellHeight: r.cellHeight,
      dpr: r.pixelRatio,
    });
  }

  /** Decode an image file for image.lua (base64 from Neovim) and tell it the picture's size. */
  private async showImage(id: number, base64: string, type: string): Promise<void> {
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      // Through an <img>, which every browser decodes every format it knows with; the first frame of
      // an animation.
      const url = URL.createObjectURL(new Blob([bytes], type ? { type } : {}));
      let bitmap: ImageBitmap;
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        bitmap = await createImageBitmap(img);
      } finally {
        URL.revokeObjectURL(url);
      }
      this.renderer.setImage(id, bitmap);
      const r = this.renderer;
      await this.nvim.lua('VimOnline.image.loaded(...)', [id, bitmap.width, bitmap.height, r.cellWidth, r.cellHeight]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.nvim.lua('VimOnline.image.failed(...)', [id, msg || 'not an image this browser can decode'])
        .catch((err) => console.warn('image', err));
    }
  }

  private applyFont(): void {
    this.renderer.setFont(fontSettings(parseGuifont(this.guifont), this.linespace));
    if (this.attached) {
      const r = this.renderer;
      this.nvim.lua('if VimOnline and VimOnline.image then VimOnline.image.cell_size(...) end', [r.cellWidth, r.cellHeight])
        .catch((e) => console.warn('image', e));
    }
    this.placeInput();
    this.resize();
  }

  /** Grid size that fits inside the root's padding. */
  private fit(): { cols: number; rows: number } {
    const p = this.padding;
    return this.renderer.fit(this.root.clientWidth - p.left - p.right, this.root.clientHeight - p.top - p.bottom);
  }

  private resize(): void {
    if (!this.attached) return;
    const { cols, rows } = this.fit();
    const r = this.renderer;
    if (cols !== this.requested.cols || rows !== this.requested.rows || cols !== r.cols || rows !== r.rows) {
      this.requested = { cols, rows };
      this.nvim.request('nvim_ui_try_resize', [cols, rows]).catch(() => {});
    }
    // The leftover strip changes size even when the grid doesn't.
    this.updateFrame();
  }

  /** VimOnline.scrollbar.<fn>(win, n) in bootstrap.lua. */
  private scrollbarCall(fn: 'scroll_to' | 'page', win: number, n: number): void {
    if (!this.attached) return;
    this.nvim.lua(`VimOnline.scrollbar.${fn}(...)`, [win, n]).catch((e) => console.warn('scrollbar', e));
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
    // The composition sent as it's typed (see compose): what of it has taken effect, and in which mode.
    let settled = '';
    let composeMode = '';
    input.addEventListener('keydown', (e) => {
      this.mobileKeys.sawKey(e);
      this.touchMenu.hide();
      this.screenKeyboard = e.key === 'Unidentified';
      if (this.screenKeyboard) this.androidKeyboard = true;
      // A physical key (on-screen keyboards send no code) with Android's keyboard: Back is Esc.
      else if (e.code && this.androidKeyboard) this.backAsEscape.enable();
      // Ctrl+Shift+V always pastes (the terminal convention): let the browser fire a paste event.
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'v') return;
      const clip = this.clipboardKey(e);
      if (clip === 'paste') return; // the browser fires a paste event (no permission prompt)
      if (clip) {
        e.preventDefault();
        e.stopPropagation();
        this.copySelection(clip === 'cut', translateKey(e));
        return;
      }
      // F11: our own fullscreen, which (unlike the browser's) can use Keyboard Lock.
      if (e.key === 'F11' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault();
        this.toggleFullscreen();
        return;
      }
      if (this.zoomKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // During a composition sent as it's typed, a key the keyboard passes on (Ctrl+C, arrows on Samsung's) is a
      // key of its own; a character is part of the composition.
      const passedOn = this.composed !== null && (e.ctrlKey || e.altKey || e.metaKey || e.key.length > 1);
      const keys = translateKey(e, passedOn);
      if (keys === null) return;
      if (passedOn) settled = this.composed ?? ''; // a correction can't go back past it
      e.preventDefault();
      e.stopPropagation();
      const modified = this.mobileKeys.modify(keys);
      // Rewritten when sent: the aliases come from the user's config.
      this.whenLive(() => this.send(this.shortcuts.rewrite(modified)));
    });
    // Samsung's keyboard sends physical keys' keydowns without a code (letters through the IME), but some
    // keyups have one (Enter's).
    input.addEventListener('keyup', (e) => {
      if (e.code && this.androidKeyboard) this.backAsEscape.enable();
    });
    // Text that didn't come through keydown: IME commits and dead-key compositions.
    // On-screen keyboards (Android's especially) send most keys this way, not as keydown.
    const text = (data: string) => {
      const keys = this.mobileKeys.modify(escapeInput(data));
      this.whenLive(() => this.send(this.shortcuts.rewrite(keys)));
    };
    // On-screen keyboards compose whole words (Samsung's, also for a physical keyboard): send the composition
    // as it changes, a correction as backspaces and the new text. Blurring doesn't end its composition, so
    // one may run on across Vim commands: a correction only goes back over text typed in insert or
    // command-line mode since the last mode change (`settled` is what has already taken effect).
    const typing = () => /^(insert|replace|cmdline_)/.test(this.renderer.mode);
    const endComposition = () => {
      input.blur(); // ends the composition (on most keyboards); the next keystroke starts fresh
      input.value = '';
      this.focus();
    };
    const compose = (data: string) => {
      const mode = this.renderer.mode;
      if (mode !== composeMode) settled = this.composed ?? '';
      composeMode = mode;
      if (!data.startsWith(settled)) {
        // The keyboard rewrote what already took effect: leave it.
        this.composed = settled = data;
        return;
      }
      const sent = [...(this.composed ?? '')];
      const now = [...data];
      let same = 0;
      while (same < sent.length && same < now.length && sent[same] === now[same]) same++;
      this.composed = data;
      if (!typing()) settled = data;
      if (sent.length > same) this.whenLive(() => this.send('<BS>'.repeat(sent.length - same)));
      if (now.length > same) text(now.slice(same).join(''));
    };
    input.addEventListener('compositionstart', () => {
      this.composed = this.screenKeyboard ? '' : null;
      settled = '';
      composeMode = this.renderer.mode;
    });
    input.addEventListener('compositionend', (e) => {
      const data = e.data;
      if (this.dropComposition) {
        // cut short: what it holds has been sent
      } else if (this.composed !== null) compose(data ?? '');
      else if (data) text(data);
      this.composed = null;
      this.dropComposition = false;
      input.value = '';
    });
    // Android keyboards paste by committing the text: one beforeinput holds all of it, then Chrome splits it
    // into an input event per line with the line breaks as insertText without data. Take it whole, as a paste.
    let pasting = false;
    input.addEventListener('beforeinput', (e) => {
      const ev = e as InputEvent;
      const data = ev.data;
      if (ev.inputType !== 'insertText' || ev.isComposing || !data || !/[\r\n]/.test(data)) return;
      e.preventDefault();
      pasting = true; // in case the split input events come anyway
      setTimeout(() => (pasting = false));
      this.whenLive(() => this.paste(data));
    });
    input.addEventListener('input', (e) => {
      const ev = e as InputEvent;
      const data = ev.data;
      if (pasting) {
        input.value = '';
        return;
      }
      if (ev.isComposing) {
        // Sticky Ctrl: send the letter just typed with Ctrl now, not when the word is committed.
        if (data && this.mobileKeys.ctrlActive) {
          text([...data].pop()!);
          if (this.composed !== null) {
            this.composed = settled = data; // sent: the composition may go on (see compose)
          } else {
            this.dropComposition = true;
            endComposition();
          }
        } else if (data != null && this.composed !== null) compose(data);
        return;
      }
      if (ev.inputType === 'insertText' && data) text(data);
      // Keys with no keydown of their own on some on-screen keyboards.
      else if (ev.inputType === 'deleteContentBackward') this.whenLive(() => this.send('<BS>'));
      else if (ev.inputType === 'insertLineBreak') this.whenLive(() => this.send('<CR>'));
      input.value = '';
    });
    input.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain');
      if (text) this.whenLive(() => this.paste(text));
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

  /** Run `fn` once Neovim reports visual mode, if it does within a moment (the mouse input is still on its way). */
  private whenVisual(fn: () => void): void {
    const until = performance.now() + 500;
    const check = () => {
      if (this.renderer.mode.startsWith('visual')) fn();
      else if (performance.now() < until) setTimeout(check, 30);
    };
    setTimeout(check, 30);
  }

  /** Copy / Cut / Paste for the selection, near `client` (viewport px). */
  private showTouchMenu(client: { x: number; y: number }): void {
    this.touchMenu.show(
      [
        { label: 'Copy', run: () => this.copySelection(false, null) },
        { label: 'Cut', run: () => this.copySelection(true, null) },
        {
          label: 'Paste',
          // Read now, in the tap's user gesture; the last copy if the browser says no.
          run: () => {
            const fallback = () => this.lastCopied.lines.join('\n');
            const read = navigator.clipboard?.readText?.() ?? Promise.reject(new Error('no clipboard'));
            // Nothing to paste: don't replace the selection with nothing.
            read.catch(fallback).then((text) => {
              text ||= fallback();
              if (text) this.paste(text);
            });
          },
        },
      ],
      client.x,
      client.y,
      this.renderer.cellHeight,
    );
  }

  /**
   * Ctrl+C/X/V (Cmd on macOS) as copy, cut and paste, depending on Neovim's mode; null leaves the key
   * to Neovim (Ctrl+C without a selection interrupts, Ctrl+V in normal mode starts a visual block).
   * Ctrl+Shift+C copies too.
   */
  private clipboardKey(e: KeyboardEvent): 'copy' | 'cut' | 'paste' | null {
    if (!this.clipboardShortcuts || !this.live || e.altKey || e.isComposing) return null;
    if (IS_MAC ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return null;
    const mode = this.renderer.mode;
    // Visual and select mode ('visual_select' is visual with 'selection' exclusive).
    const selecting = mode.startsWith('visual');
    const k = e.key.toLowerCase();
    if (k === 'c' && selecting && (!e.shiftKey || !IS_MAC)) return 'copy';
    if (k === 'x' && selecting && !e.shiftKey) return 'cut';
    if (k === 'v' && !e.shiftKey) {
      const typing = mode === 'insert' || mode === 'replace' || mode.startsWith('cmdline_') || mode === 'terminal';
      // Cmd+V is free on macOS, so it pastes in normal mode too (after the cursor, like "+p).
      if (typing || selecting || (IS_MAC && mode === 'normal')) return 'paste';
    }
    return null;
  }

  /**
   * Copy (or cut) the selection to the system clipboard. The clipboard write starts now, while the
   * key event still counts as a user gesture (Safari refuses one started after Neovim replies), and
   * gets its text once Neovim has yanked it. If nothing was selected after all, `keys` goes to Neovim.
   */
  private copySelection(cut: boolean, keys: string | null): void {
    let resolve: (blob: Blob) => void = () => {};
    let reject: (err: Error) => void = () => {};
    const blob = new Promise<Blob>((res, rej) => ((resolve = res), (reject = rej)));
    blob.catch(() => {}); // rejected when nothing was copied
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      try {
        navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).catch((err) => {
          console.warn('Clipboard write failed; text kept inside the editor only.', err);
        });
        this.pendingCopy = (text) => resolve(new Blob([text], { type: 'text/plain' }));
      } catch (err) {
        console.warn('ClipboardItem write unavailable; using writeText.', err);
      }
    }
    // The provider's clipboard_copy notification arrives before this request's reply.
    this.nvim
      .lua<boolean>('return VimOnline.clipboard.copy(...)', [cut])
      .then((copied) => {
        if (copied) return;
        reject(new Error('nothing selected'));
        if (keys) this.send(this.shortcuts.rewrite(keys));
      })
      .catch((err) => {
        reject(err);
        console.error('copy', err);
      })
      .finally(() => (this.pendingCopy = null));
  }

  /** Ctrl/Cmd with +, - or 0 (main row or numpad): zoom in, out, or back to the config's size. */
  private zoomKey(e: KeyboardEvent): boolean {
    if (!this.zoomKeys || e.altKey) return false;
    if (IS_MAC ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return false;
    // Once live: the zoom works from the config's 'guifont'.
    if (e.key === '=' || e.key === '+' || e.code === 'NumpadAdd') this.whenLive(() => this.zoom.step(1));
    else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') this.whenLive(() => this.zoom.step(-1));
    else if ((e.key === '0' && !e.shiftKey) || e.code === 'Numpad0') this.whenLive(() => this.zoom.reset());
    else return false;
    return true;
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
      if (!this.live) return; // a click on the last session's screen would land somewhere else
      const { row, col } = cell(e);
      this.nvim.request('nvim_input_mouse', [button, action, mods(e), 0, row, col]).catch(() => {});
    };

    canvas.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.focus();
      const b = buttons[e.button];
      if (!b) return;
      // Cmd+click (Ctrl+click elsewhere) on a link opens it instead of reaching Neovim.
      const link = b === 'left' && isLinkKey(e) ? this.linkAt(cell(e)) : null;
      if (link) {
        const w = window.open(link, '_blank');
        if (w) w.opener = null;
        return;
      }
      dragButton = b;
      this.dragging = true;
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
      this.dragging = false;
      this.updateMouseCursor();
    });
    // The cursor follows the cell under the mouse (kept while dragging, e.g. a separator).
    canvas.addEventListener('mousemove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
      this.linkKey = isLinkKey(e);
      this.updateMouseCursor();
    });
    canvas.addEventListener('mouseleave', () => (this.hover = null));
    const linkKey = (e: KeyboardEvent) => {
      if (e.key !== 'Meta' && e.key !== 'Control') return;
      this.linkKey = isLinkKey(e);
      this.updateMouseCursor();
    };
    window.addEventListener('keydown', linkKey, true);
    window.addEventListener('keyup', linkKey, true);
    window.addEventListener('blur', () => {
      this.linkKey = false;
      this.updateMouseCursor();
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Touch: tap clicks, drag scrolls the window under the finger, long press + drag selects, pinch zooms
    // (touch-action: none in style.css).
    const leftMouse = (action: string, { row, col }: Cell, mods = '') => {
      if (this.live) this.nvim.request('nvim_input_mouse', ['left', action, mods, 0, row, col]).catch(() => {});
    };
    let pinchBase = 0;
    new TouchGestures(canvas, {
      cellAt: (x, y) => this.renderer.cellAt(x, y),
      cellWidth: () => this.renderer.cellWidth,
      cellHeight: () => this.renderer.cellHeight,
      tap: (cell) => {
        this.focus();
        leftMouse('press', cell);
        leftMouse('release', cell);
      },
      scroll: ({ row, col }, lines, cols) =>
        this.live ? this.nvim.lua('VimOnline.scrollbar.touch(...)', [row, col, lines, cols]) : Promise.resolve(),
      select: (action, cell, client) => {
        if (action !== 'word') leftMouse(action, cell);
        else {
          // Held still: select the word there, as a double click does.
          leftMouse('release', cell);
          leftMouse('press', cell, '2');
          leftMouse('release', cell, '2');
        }
        // Something was selected: offer to copy it.
        if (action === 'release' || action === 'word') this.whenVisual(() => this.showTouchMenu(client));
      },
      inSelection: ({ row, col }) =>
        this.live ? this.nvim.lua<boolean>('return VimOnline.touch.in_selection(...)', [row, col]) : Promise.resolve(false),
      menu: (client) => this.showTouchMenu(client),
      // Like Ctrl+wheel: whole points, kept across reloads, off with g:vimonline_zoom_keys = 0.
      pinchStart: () => (pinchBase = this.zoom.points),
      pinch: (scale) => {
        if (!this.zoomKeys || !this.live) return;
        const steps = Math.round(pinchBase * scale) - Math.round(this.zoom.points);
        if (steps) this.zoom.step(steps);
      },
    });

    // Ctrl+wheel (and trackpad pinch, which Chromium sends as Ctrl+wheel; Cmd+wheel on macOS) zooms.
    // Caught on the root so it also works over the padding, where the browser would zoom the page.
    let zoomAccum = 0;
    this.root.addEventListener('wheel', (e) => {
      if (!this.zoomKeys || !(e.ctrlKey || (IS_MAC && e.metaKey))) return;
      e.preventDefault();
      e.stopPropagation();
      // About one step per mouse-wheel notch; pinches send many small deltas.
      zoomAccum += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 33 : e.deltaY;
      const steps = Math.trunc(zoomAccum / 100);
      if (!steps) return;
      zoomAccum -= steps * 100;
      const n = -Math.sign(steps) * Math.min(Math.abs(steps), 3);
      this.whenLive(() => this.zoom.step(n));
    }, { capture: true, passive: false });

    let wheelAccum = 0;
    this.wheel = (e) => {
      e.preventDefault();
      const step = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * this.renderer.cellHeight : e.deltaY;
      wheelAccum += step;
      const lines = Math.trunc(wheelAccum / this.renderer.cellHeight);
      if (!lines) return;
      wheelAccum -= lines * this.renderer.cellHeight;
      for (let i = 0; i < Math.min(Math.abs(lines), 10); i++) mouse('wheel', lines > 0 ? 'down' : 'up', e);
    };
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
  }

  /** What the cell under the mouse is, or null when cursors are off (the text cursor everywhere). */
  private hitAt({ row, col }: Cell): Hit | null {
    if (!this.mouseCursors || !this.live || !this.mouseLayout) return null;
    return hitTest(this.mouseLayout, row, col);
  }

  /** The link at a cell, if it's in a window's text. */
  private linkAt(cell: Cell): string | null {
    const hit = this.hitAt(cell);
    if (hit?.kind !== 'text') return null;
    const url = this.renderer.linkAt(cell.row, cell.col, hit.left, hit.right);
    return url && /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
  }

  private updateMouseCursor(): void {
    if (this.dragging || !this.hover) return;
    const cell = this.renderer.cellAt(this.hover.x, this.hover.y);
    const hit = this.hitAt(cell);
    let cursor = '';
    if (hit && hit.kind !== 'text') cursor = hit.kind;
    else if (hit && this.renderer.isImageAt(cell.row, cell.col)) cursor = 'default';
    else if (hit && this.linkKey && this.linkAt(cell)) cursor = 'pointer';
    if (this.renderer.canvas.style.cursor !== cursor) this.renderer.canvas.style.cursor = cursor;
  }

  private bindClipboard(): void {
    this.nvim.on('vimonline_clipboard_copy', ([lines, regtype]) => {
      this.lastCopied = { lines: lines as string[], regtype: regtype as string };
      // Linewise registers already end in an empty line, so the text ends in a newline.
      const text = (lines as string[]).join('\n');
      const pending = this.pendingCopy;
      if (pending) {
        this.pendingCopy = null;
        pending(text);
        return;
      }
      navigator.clipboard?.writeText(text).catch((e) => {
        console.warn('Clipboard write failed; text kept inside the editor only.', e);
      });
    });
    this.nvim.handle('vimonline_clipboard_paste', async () => {
      try {
        return this.clipboardRegister(await navigator.clipboard.readText());
      } catch {
        return [this.lastCopied.lines, this.lastCopied.regtype];
      }
    });
  }

  /**
   * Clipboard text as a register for the provider: ours as Neovim copied it, anything else linewise if it
   * ends in a newline (the provider's format: linewise lines end with an empty one).
   */
  private clipboardRegister(text: string): [string[], string] {
    text = text.replace(/\r\n/g, '\n');
    const ours = this.lastCopied;
    if (text === ours.lines.join('\n')) return [ours.lines, ours.regtype];
    return [text.split('\n'), text.endsWith('\n') ? 'V' : 'v'];
  }

  /** Text from a paste event: typed in like a paste, or in normal mode put after the cursor like "+p. */
  private paste(text: string): void {
    if (this.renderer.mode !== 'normal') {
      this.nvim.request('nvim_paste', [text, true, -1]).catch((err) => console.error('paste', err));
      return;
    }
    const [reg, regtype] = this.clipboardRegister(text);
    const lines = [...reg]; // may be lastCopied's own array
    const linewise = regtype === 'V' && lines.length > 1 && lines[lines.length - 1] === '';
    if (linewise) lines.pop();
    const type = linewise ? 'l' : regtype.startsWith('\x16') ? 'b' : 'c';
    // Like p, a linewise put leaves the cursor on the first new line (`follow` would go past them, like gp).
    const put = "local lines, type = ...; vim.api.nvim_put(lines, type, true, type ~= 'l'); if type == 'l' then vim.cmd('normal! ^') end";
    this.nvim.lua(put, [lines, type]).catch((err) => console.error('paste', err));
  }
}
