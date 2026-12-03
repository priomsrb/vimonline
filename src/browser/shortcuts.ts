// Which keys the browser lets us have, and what we do about the ones it doesn't.
//
// Phase 0 findings (docs/spikes.md):
// - normal tab (Chrome, Firefox): Ctrl+W, Ctrl+T, Ctrl+N (and Ctrl+Tab/PageUp/PageDown) are reserved.
// - Chromium fullscreen started from JS + Keyboard Lock API: everything reaches the page.
// - Chromium installed app window: everything reaches the page, no fullscreen needed.

/** How much of the keyboard we currently get. */
export type KeyMode =
  | 'tab' // normal browser tab: Ctrl+W/T/N go to the browser
  | 'fullscreen' // fullscreen without Keyboard Lock (Firefox, Safari): still reserved
  | 'locked' // fullscreen + Keyboard Lock: all keys
  | 'app'; // installed app window: all keys

interface KeyboardLockApi {
  lock(keys?: string[]): Promise<void>;
  unlock(): void;
}

const keyboardApi = (navigator as Navigator & { keyboard?: KeyboardLockApi }).keyboard;
export const keyboardLockSupported = typeof keyboardApi?.lock === 'function';

/** macOS, iPadOS and iOS: the browser's shortcuts use Cmd, so Ctrl+W/T/N always reach the page. */
const ctrlKeysFree = /Mac|iPhone|iPad|iPod/i.test(
  (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '',
);

const APP_DISPLAY_MODES =['standalone', 'minimal-ui', 'window-controls-overlay'];
export class Shortcuts {
  private locked = false;
  private aliases = new Map<string, string>();
  private modifiedBuffers = 0;
  /** Modified buffers hot exit can't bring back ('buftype' acwrite etc.: oil.nvim, fugitive). */
  private unrecoverableBuffers = 0;
  private closeGuard = true;
  private confirmClose: 'auto' | 'always' | 'never' = 'auto';
  /**
   * Stores unsaved changes for the next visit right now, synchronously; false when it can't (no
   * hot exit in ?fresh mode, storage full). Set by the page when hot exit is on.
   */
  keepUnsaved: () => boolean = () => false;
  /**
   * The user cancelled the "Leave site?" prompt for a close that looked like Ctrl+W: they meant
   * Vim's <C-w>, which the browser kept. Set by the editor to send it to Neovim.
   */
  onCancelledCtrlW: () => void = () => {};
  /**
   * The modifiers held as of the latest key event. The browser swallows the W of Ctrl+W in a tab, so
   * "Ctrl is down" is all the page sees of it. Keys that would unload the page and do reach it
   * (Ctrl+R, F5) go to Neovim instead, so they can't be mistaken for it.
   */
  private heldModifiers: { ctrl: boolean; shift: boolean; alt: boolean; meta: boolean } | null = null;
  private readonly listeners = new Set<(mode: KeyMode) => void>();

  constructor() {
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) this.locked = false;
      this.emit();
    });
    for (const m of APP_DISPLAY_MODES) {
      matchMedia(`(display-mode: ${m})`).addEventListener('change', () => this.emit());
    }
    const track = (e: KeyboardEvent) => {
      const m = { ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey };
      this.heldModifiers = m.ctrl || m.shift || m.alt || m.meta ? m : null;
    };
    window.addEventListener('keydown', track, true);
    window.addEventListener('keyup', track, true);
    // The keyup goes elsewhere once focus leaves (or the prompt takes it).
    window.addEventListener('blur', () => (this.heldModifiers = null));
    window.addEventListener('beforeunload', (e) => {
      const ctrlW = this.looksLikeCtrlW();
      if (!ctrlW && !this.shouldConfirmClose()) return;
      e.preventDefault();
      e.returnValue = '';
      this.heldModifiers = null;
      // The prompt blocks this thread; the timer only runs if the page is still here afterwards,
      // i.e. the user chose to stay.
      if (ctrlW) setTimeout(() => this.onCancelledCtrlW(), 0);
    });
  }

  /**
   * The page is unloading while Ctrl alone is held and the browser keeps Ctrl+W: almost certainly
   * Ctrl+W (also Ctrl+F4), meant for Vim. Closing with the mouse or the address bar doesn't hold Ctrl.
   */
  private looksLikeCtrlW(): boolean {
    const m = this.heldModifiers;
    if (!m || !m.ctrl || m.shift || m.alt || m.meta) return false;
    return this.closeGuard && this.confirmClose !== 'never' && this.reservedKeysLost;
  }

  get mode(): KeyMode {
    if (APP_DISPLAY_MODES.some((m) => matchMedia(`(display-mode: ${m})`).matches)) return 'app';
    if (document.fullscreenElement) return this.locked ? 'locked' : 'fullscreen';
    return 'tab';
  }

  /** True when Ctrl+W/T/N can't reach the page, so aliases apply. */
  get reservedKeysLost(): boolean {
    if (ctrlKeysFree) return false;
    const m = this.mode;
    return m === 'tab' || m === 'fullscreen';
  }

  onModeChange(fn: (mode: KeyMode) => void): void {
    this.listeners.add(fn);
  }

  private emit(): void {
    const m = this.mode;
    for (const fn of this.listeners) fn(m);
  }

  /** Replace the alias table (from g:vimonline_key_aliases). */
  setAliases(table: unknown): void {
    this.aliases.clear();
    if (table && typeof table === 'object' && !Array.isArray(table)) {
      for (const [from, to] of Object.entries(table as Record<string, unknown>)) {
        if (typeof to === 'string') this.aliases.set(normalizeKey(from), to);
      }
    }
  }

  /** Apply aliases to a translated key, only while the real keys are unavailable. */
  rewrite(keys: string): string {
    if (!this.reservedKeysLost) return keys;
    return this.aliases.get(normalizeKey(keys)) ?? keys;
  }

  setModifiedBuffers(n: number, unrecoverable = 0): void {
    this.modifiedBuffers = n;
    this.unrecoverableBuffers = unrecoverable;
  }

  /** g:vimonline_confirm_close: 'auto' (default), 1 = always in a tab, 0 = never. */
  setConfirmClose(value: unknown): void {
    this.confirmClose = value === 0 || value === false ? 'never'
      : value === 1 || value === true ? 'always' : 'auto';
  }

  /** Neovim has exited (and saved on its way out): leaving the page loses nothing any more. */
  stopGuardingClose(): void {
    this.closeGuard = false;
  }

  /**
   * Confirm before the page closes only if something would be lost. Hot exit brings unsaved changes
   * back on the next visit, so an accidental Ctrl+W in a tab costs a reload, not work. 'always'
   * (the old behaviour) also confirms whenever Ctrl+W/T/N go to the browser.
   */
  shouldConfirmClose(): boolean {
    if (!this.closeGuard || this.confirmClose === 'never') return false;
    if (this.confirmClose === 'always') return this.modifiedBuffers > 0 || this.reservedKeysLost;
    if (this.unrecoverableBuffers > 0) return true;
    return this.modifiedBuffers > 0 && !this.keepUnsaved();
  }

  async toggleFullscreen(): Promise<void> {
    if (document.fullscreenElement) {
      keyboardApi?.unlock();
      this.locked = false;
      await document.exitFullscreen();
      return;
    }
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    if (keyboardLockSupported) {
      try {
        await keyboardApi!.lock(); // all keys; a long Escape press still exits fullscreen
        this.locked = true;
      } catch (e) {
        console.warn('Keyboard Lock failed', e);
      }
    }
    this.emit();
  }
}

/** Canonical form for comparing key notations case-insensitively: "<a-w>" == "<A-w>". */
function normalizeKey(k: string): string {
  const m = /^<(.*)>$/.exec(k);
  if (!m) return k;
  const parts = m[1].split('-');
  const key = parts.pop()!;
  const mods = parts.map((p) => p.toUpperCase()).map((p) => (p === 'M' ? 'A' : p)).sort().join('-');
  // <C-W> and <C-w> are the same key; <A-W> and <A-w> are not (Shift is in the character).
  const keep = key.length === 1 && !mods.split('-').includes('C');
  return `<${mods ? mods + '-' : ''}${keep ? key : key.toLowerCase()}>`;
}
