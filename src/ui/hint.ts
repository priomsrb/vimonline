// Small dismissible notice in the corner of the editor.

export interface HintAction {
  label: string;
  run: () => void;
}

/** A line of text; actions in it are shown as links. */
export type HintLine = string | (string | HintAction)[];

export class Hint {
  private readonly el: HTMLDivElement;

  constructor(parent: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'hint';
    this.el.setAttribute('role', 'status');
    this.el.hidden = true;
    parent.append(this.el);
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  show(lines: HintLine[], actions: HintAction[] = [], onDismiss?: () => void): void {
    this.el.replaceChildren();
    for (const line of lines) {
      const p = document.createElement('p');
      for (const part of typeof line === 'string' ? [line] : line) {
        if (typeof part === 'string') {
          p.append(part);
          continue;
        }
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'hint-link';
        link.textContent = part.label;
        link.addEventListener('click', () => { this.hide(); part.run(); });
        p.append(link);
      }
      this.el.append(p);
    }
    const bar = document.createElement('div');
    bar.className = 'hint-actions';
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      b.addEventListener('click', () => { this.hide(); a.run(); });
      bar.append(b);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Got it';
    close.addEventListener('click', () => { this.hide(); onDismiss?.(); });
    bar.append(close);
    this.el.append(bar);
    this.el.hidden = false;
  }

  hide(): void {
    this.el.hidden = true;
  }
}
