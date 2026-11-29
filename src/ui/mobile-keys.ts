// On-screen extra keys for touch devices: Esc, a sticky Ctrl, Tab and the symbols phone keyboards
// bury. A row pinned just above the on-screen keyboard (see .mobile-keys in style.css).
//
// Ctrl: one tap applies it to the next key (Ctrl, w = <C-w>); a second tap within DOUBLE_TAP_MS locks
// it until it's tapped again. g:vimanywhere_mobile_keys: 'auto' (touch devices), 1 (always), 0 (never).

import { withCtrl } from './keys';

const DOUBLE_TAP_MS = 350;
const SYMBOLS = [':', '/', '|', '\\', '-', '_', '~', '`', '*', '#', '%', '^', '$', '&', '!', '@',
  '"', "'", '=', '+', '<', '>', '(', ')', '[', ']', '{', '}', ';', ','];

type CtrlState = 'off' | 'once' | 'locked';
export type MobileKeysSetting = 'auto' | boolean;

export interface MobileKeysHost {
  /** Send keys (Neovim notation) to Neovim. */
  send(keys: string): void;
  /** The bar was shown or hidden: the editor's size changed. */
  onToggle(): void;
}

export class MobileKeys {
  readonly bar: HTMLElement;
  private readonly ctrlButton: HTMLElement;
  private ctrl: CtrlState = 'off';
  private lastCtrlTap = 0;
  private setting: MobileKeysSetting = 'auto';
  /** A key only a real keyboard has (Esc, Ctrl, Alt, Cmd) was pressed: 'auto' hides the bar. */
  private hardwareKeyboard = false;
  private readonly coarse = window.matchMedia?.('(pointer: coarse)');

  constructor(private readonly host: MobileKeysHost) {
    this.bar = document.createElement('div');
    this.bar.className = 'mobile-keys';
    this.bar.hidden = true; // until apply()
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Extra keys');

    const fixed = document.createElement('div');
    fixed.className = 'mobile-keys-fixed';
    fixed.append(this.key('Esc', () => this.press('<Esc>')));
    this.ctrlButton = this.key('Ctrl', () => this.tapCtrl());
    this.ctrlButton.setAttribute('aria-pressed', 'false');
    fixed.append(this.ctrlButton, this.key('Tab', () => this.press('<Tab>')));

    const symbols = document.createElement('div');
    symbols.className = 'mobile-keys-symbols';
    for (const s of SYMBOLS) symbols.append(this.key(s, () => this.press(s === '<' ? '<lt>' : s)));

    this.bar.append(fixed, symbols);
    this.coarse?.addEventListener?.('change', () => this.apply());
    this.trackViewport();
    this.apply();
  }

  get visible(): boolean {
    return !this.bar.hidden;
  }

  /** g:vimanywhere_mobile_keys. */
  setSetting(value: unknown): void {
    this.setting = value === 0 || value === false ? false : value === 1 || value === true ? true : 'auto';
    this.apply();
  }

  /**
   * Keys typed on the device's keyboard, with the sticky Ctrl applied (and used up, unless locked).
   * `keys` is one key in Neovim notation; for text, only the first character gets Ctrl.
   */
  modify(keys: string): string {
    if (this.ctrl === 'off') return keys;
    if (this.ctrl === 'once') this.setCtrl('off');
    return withCtrl(keys);
  }

  /** True while Ctrl will apply to the next key. */
  get ctrlActive(): boolean {
    return this.ctrl !== 'off';
  }

  /** A keydown from a real keyboard: one with keys an on-screen keyboard doesn't have hides the bar ('auto'). */
  sawKey(e: KeyboardEvent): void {
    if (this.hardwareKeyboard || e.keyCode === 229) return;
    if (e.key === 'Escape' || e.ctrlKey || e.altKey || e.metaKey) {
      this.hardwareKeyboard = true;
      this.apply();
    }
  }

  private apply(): void {
    const show = this.setting === 'auto' ? !!this.coarse?.matches && !this.hardwareKeyboard : this.setting;
    if (show === this.visible) return;
    this.bar.hidden = !show;
    document.documentElement.classList.toggle('has-mobile-keys', show);
    if (!show) this.setCtrl('off');
    this.host.onToggle();
  }

  private press(keys: string): void {
    this.host.send(this.modify(keys));
  }

  private tapCtrl(): void {
    const now = performance.now();
    const double = now - this.lastCtrlTap < DOUBLE_TAP_MS;
    this.lastCtrlTap = now;
    if (this.ctrl === 'off') this.setCtrl('once');
    else if (this.ctrl === 'once' && double) this.setCtrl('locked');
    else this.setCtrl('off');
  }

  private setCtrl(state: CtrlState): void {
    this.ctrl = state;
    this.ctrlButton.classList.toggle('active', state !== 'off');
    this.ctrlButton.classList.toggle('locked', state === 'locked');
    this.ctrlButton.setAttribute('aria-pressed', state === 'off' ? 'false' : 'true');
  }

  /**
   * A key that never takes focus: taking it would close the on-screen keyboard. A tap fires on pointerup,
   * unless the pointer was cancelled (the row was scrolled instead).
   */
  private key(label: string, run: () => void): HTMLElement {
    const el = document.createElement('div');
    el.className = 'mobile-key';
    el.textContent = label;
    el.setAttribute('role', 'button');
    let down = -1;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); // no compatibility mousedown, so the hidden textarea keeps focus
      down = e.pointerId;
      el.classList.add('pressed');
    });
    const end = (e: PointerEvent, fire: boolean) => {
      if (e.pointerId !== down) return;
      down = -1;
      el.classList.remove('pressed');
      if (fire) run();
    };
    el.addEventListener('pointerup', (e) => end(e, true));
    el.addEventListener('pointercancel', (e) => end(e, false));
    el.addEventListener('pointerleave', (e) => end(e, false));
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    return el;
  }

  /**
   * Keep the bar (and the editor's bottom edge) above the on-screen keyboard. Chromium resizes the layout
   * for it (interactive-widget=resizes-content in index.html); Safari only shrinks the visual viewport.
   */
  private trackViewport(): void {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const covered = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty('--keyboard-inset', `${covered}px`);
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    update();
  }
}
