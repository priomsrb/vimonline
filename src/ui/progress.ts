// A small corner indicator for background work (plugin downloads, Neovim's runtime for offline use).

export interface ProgressTask {
  (text: string): void;
  done(): void;
}

export class Progress {
  private readonly el: HTMLElement;
  private readonly tasks = new Map<number, { label: string; text: string; background: boolean }>();
  private nextId = 0;
  private hideTimer = 0;
  private lastActive = 0;

  constructor(parent: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'progress';
    this.el.setAttribute('role', 'status');
    this.el.hidden = true;
    parent.append(this.el);
  }

  /** Is anything running (or was it a moment ago)? Background tasks don't count. */
  get busy(): boolean {
    return [...this.tasks.values()].some((t) => !t.background) || performance.now() - this.lastActive < 5000;
  }

  /** `background`: shown, but doesn't make `busy` true (nothing waits for it). */
  task(label: string, { background = false } = {}): ProgressTask {
    const id = ++this.nextId;
    this.tasks.set(id, { label, text: '', background });
    this.touch(id);
    this.render();
    const update = (text: string) => {
      const t = this.tasks.get(id);
      if (!t) return;
      t.text = text;
      this.touch(id);
      this.render();
    };
    return Object.assign(update, {
      done: () => {
        this.touch(id);
        this.tasks.delete(id);
        this.render();
      },
    });
  }

  private touch(id: number): void {
    if (!this.tasks.get(id)?.background) this.lastActive = performance.now();
  }

  private render(): void {
    clearTimeout(this.hideTimer);
    if (!this.tasks.size) {
      this.hideTimer = window.setTimeout(() => { this.el.hidden = true; }, 800);
      return;
    }
    const all = [...this.tasks.values()];
    const latest = all[all.length - 1];
    const more = all.length > 1 ? ` (+${all.length - 1} more)` : '';
    this.el.textContent = `Downloading ${latest.label}${latest.text ? `: ${latest.text}` : ''}${more}`;
    this.el.hidden = false;
  }
}
