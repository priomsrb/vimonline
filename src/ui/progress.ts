// A small corner indicator for background work (plugin downloads).

export interface ProgressTask {
  (text: string): void;
  done(): void;
}

export class Progress {
  private readonly el: HTMLElement;
  private readonly tasks = new Map<number, { label: string; text: string }>();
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

  /** Is anything running (or was it a moment ago)? */
  get busy(): boolean {
    return this.tasks.size > 0 || performance.now() - this.lastActive < 5000;
  }

  task(label: string): ProgressTask {
    const id = ++this.nextId;
    this.tasks.set(id, { label, text: '' });
    this.render();
    const update = (text: string) => {
      const t = this.tasks.get(id);
      if (!t) return;
      t.text = text;
      this.render();
    };
    return Object.assign(update, {
      done: () => {
        this.tasks.delete(id);
        this.render();
      },
    });
  }

  private render(): void {
    this.lastActive = performance.now();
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
