// Shown over the (dimmed) last screen once Neovim has exited, e.g. after :q.

export interface ExitScreenOptions {
  title: string;
  lines: string[];
  /** The main button; Enter runs it too. */
  primary: { label: string; run: () => void };
  /** Quieter choices under the main button, one per line; `small` ones are quieter still. */
  others?: ExitAction[];
}

export interface ExitAction {
  label: string;
  /** May resolve to a message instead: it didn't work, so the message is shown and the card stays usable. */
  run: () => void | Promise<string | void>;
  small?: boolean;
}

export function showExitScreen(opts: ExitScreenOptions): void {
  document.querySelector('.exit-screen')?.remove();
  const backdrop = document.createElement('div');
  backdrop.className = 'exit-screen';
  const card = document.createElement('div');
  card.className = 'exit-card';
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-labelledby', 'exit-title');

  const h = document.createElement('h2');
  h.id = 'exit-title';
  h.textContent = opts.title;
  card.append(h);
  for (const line of opts.lines) {
    const p = document.createElement('p');
    p.textContent = line;
    card.append(p);
  }

  const actions = document.createElement('div');
  actions.className = 'exit-actions';
  let ran = false;
  const note = document.createElement('p');
  note.className = 'exit-note';
  note.setAttribute('role', 'status');
  const button = (a: ExitAction, primary: boolean) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = primary ? 'primary' : '';
    b.textContent = a.label;
    b.addEventListener('click', () => {
      if (ran) return;
      ran = true;
      b.disabled = true;
      void Promise.resolve(a.run()).then((failed) => {
        if (!failed) return;
        note.textContent = failed;
        if (!note.isConnected) actions.after(note);
        ran = false;
        b.disabled = false;
        b.focus();
      });
    });
    return b;
  };
  const buttons = [button(opts.primary, true)];
  for (const o of opts.others ?? []) {
    const b = button(o, false);
    if (o.small) b.classList.add('small');
    buttons.push(b);
  }
  actions.append(...buttons);
  card.append(actions);
  backdrop.append(card);
  document.body.append(backdrop);

  // The selected choice (j/k, arrows, Tab, hover) is the focused button; the Enter badge follows it.
  const kbd = document.createElement('kbd');
  kbd.textContent = 'Enter';
  let selected = 0;
  const select = (i: number) => {
    selected = (i + buttons.length) % buttons.length;
    const b = buttons[selected];
    b.append(kbd);
    // Off the editor's hidden input (also closes a touch keyboard).
    b.focus({ focusVisible: true } as FocusOptions);
  };
  buttons.forEach((b, i) => {
    b.addEventListener('focus', () => { if (selected !== i) select(i); });
    b.addEventListener('pointerenter', () => select(i));
  });
  select(0);
  // Clicks elsewhere on the backdrop don't take the selection away.
  backdrop.addEventListener('mousedown', (e) => { if (!(e.target as Element).closest('button')) e.preventDefault(); });

  window.addEventListener('keydown', (e) => {
    if (!backdrop.isConnected || e.ctrlKey || e.altKey || e.metaKey) return;
    let handled = true;
    switch (e.key) {
      case 'j': case 'ArrowDown': select(selected + 1); break;
      case 'k': case 'ArrowUp': select(selected - 1); break;
      case 'g': case 'Home': select(0); break;
      case 'G': case 'End': select(buttons.length - 1); break;
      case 'Enter': case ' ':
        if (!e.repeat) buttons[selected].click();
        break;
      default: handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });
}
