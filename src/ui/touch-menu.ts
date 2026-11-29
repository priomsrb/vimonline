// Floating Copy / Cut / Paste menu for a touch selection, shown above the finger (like Android's and
// iOS's text selection toolbar). Its buttons never take focus, so the on-screen keyboard stays as it is.

export interface TouchMenuItem {
  label: string;
  run: () => void;
}

/** Space (CSS px) between the menu and the finger. */
const GAP = 12;

export class TouchMenu {
  readonly el: HTMLElement;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'touch-menu';
    this.el.setAttribute('role', 'menu');
    this.el.hidden = true;
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  /** Show `items` near (x, y) (viewport px): above it, or below if there's no room. */
  show(items: TouchMenuItem[], x: number, y: number, cellHeight: number): void {
    this.el.replaceChildren(...items.map((item) => this.button(item)));
    this.el.hidden = false;
    const { width, height } = this.el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const left = Math.max(4, Math.min(vw - width - 4, x - width / 2));
    let top = y - cellHeight / 2 - GAP - height;
    if (top < 4) top = y + cellHeight / 2 + GAP;
    this.el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }

  hide(): void {
    this.el.hidden = true;
  }

  private button(item: TouchMenuItem): HTMLElement {
    const el = document.createElement('div');
    el.className = 'touch-menu-item';
    el.setAttribute('role', 'menuitem');
    el.textContent = item.label;
    el.addEventListener('pointerdown', (e) => e.preventDefault()); // keep focus where it is
    el.addEventListener('mousedown', (e) => e.preventDefault());
    // On click: the clipboard needs a user gesture, and a click is one everywhere (Safari included).
    el.addEventListener('click', () => {
      this.hide();
      item.run();
    });
    return el;
  }
}
