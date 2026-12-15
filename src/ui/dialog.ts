// A small modal dialog. Resolves with the chosen button's value (or the cancel value on Escape).

import './dialog.css';

export interface DialogButton<T> {
  label: string;
  value: T;
  primary?: boolean;
  /** Runs inside the click itself, before the dialog closes: for what needs a user gesture (file pickers). */
  action?: () => void;
  /** Gets the button once it exists (to enable or disable it). */
  ref?: (button: HTMLButtonElement) => void;
}

export interface DialogOptions<T> {
  title: string;
  /** Paragraphs of text, or ready-made nodes. */
  body: (string | Node)[];
  buttons: DialogButton<T>[];
  /** Returned on Escape / backdrop click. */
  cancelValue: T;
  /** What to focus first (default: the primary button). Enter in an input picks the primary button. */
  initialFocus?: HTMLElement;
}

export function showDialog<T>(opts: DialogOptions<T>): Promise<T> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'dialog-backdrop';
    const box = document.createElement('div');
    box.className = 'dialog';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const title = document.createElement('h2');
    title.textContent = opts.title;
    title.id = `dialog-title-${Date.now()}`;
    box.setAttribute('aria-labelledby', title.id);
    box.append(title);
    for (const part of opts.body) {
      if (typeof part === 'string') {
        const p = document.createElement('p');
        p.textContent = part;
        box.append(p);
      } else {
        box.append(part);
      }
    }
    const bar = document.createElement('div');
    bar.className = 'dialog-actions';
    let primary: HTMLButtonElement | null = null;
    for (const b of opts.buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b.label;
      if (b.primary) { btn.classList.add('primary'); primary = btn; }
      btn.addEventListener('click', () => { b.action?.(); close(b.value); });
      b.ref?.(btn);
      bar.append(btn);
    }
    box.append(bar);
    backdrop.append(box);

    const previousFocus = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(opts.cancelValue); }
      if (e.key === 'Enter' && e.target instanceof HTMLInputElement && primary) { e.preventDefault(); primary.click(); }
      // Keep Tab inside the dialog.
      if (e.key === 'Tab') {
        const items = [...box.querySelectorAll<HTMLElement>('input, textarea, select, button, a[href]')]
          .filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
        const i = items.indexOf(document.activeElement as HTMLElement);
        const next = items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length];
        e.preventDefault();
        next.focus();
      }
    };
    const close = (value: T) => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      previousFocus?.focus({ preventScroll: true });
      resolve(value);
    };
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(opts.cancelValue); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    (opts.initialFocus ?? primary ?? bar.querySelector('button'))?.focus();
  });
}

/** A <pre> showing the first lines of some text. */
export function preview(text: string, maxLines = 24): HTMLElement {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const pre = document.createElement('pre');
  pre.className = 'dialog-preview';
  pre.textContent = lines.slice(0, maxLines).join('\n') + (lines.length > maxLines ? `\n… (${lines.length - maxLines} more lines)` : '');
  return pre;
}
