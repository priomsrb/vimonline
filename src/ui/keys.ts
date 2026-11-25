// Translate browser KeyboardEvents into Neovim key notation for nvim_input().

const SPECIAL: Record<string, string> = {
  Backspace: 'BS', Tab: 'Tab', Enter: 'CR', Escape: 'Esc', Delete: 'Del', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Help: 'Help', Undo: 'Undo',
};
for (let i = 1; i <= 24; i++) SPECIAL[`F${i}`] = `F${i}`;

/** Printable characters that need a name inside <...>. */
const CHAR_NAMES: Record<string, string> = { '<': 'lt', '\\': 'Bslash', '|': 'Bar', ' ': 'Space' };

const IGNORED = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock',
  'Dead', 'Unidentified', 'Process', 'ContextMenu', 'OS', 'Hyper', 'Super', 'Fn',
]);

/** Escape literal text for nvim_input (only "<" is special). */
export function escapeInput(text: string): string {
  return text.replace(/</g, '<lt>');
}

/**
 * Neovim key notation for the event, or null if the browser should handle it
 * (modifier-only presses, IME composition, dead keys).
 */
export function translateKey(e: KeyboardEvent): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  const key = e.key;
  if (IGNORED.has(key)) return null;

  // AltGr on Windows reports Ctrl+Alt; the produced character already accounts for it.
  const altGr = e.getModifierState?.('AltGraph');
  const ctrl = e.ctrlKey && !altGr;
  const alt = e.altKey && !altGr;
  const meta = e.metaKey;

  if ([...key].length === 1) {
    if (!ctrl && !alt && !meta) return key === '<' ? '<lt>' : key;
    let name = CHAR_NAMES[key] ?? key;
    let shift = '';
    // Ctrl+Shift+letter: keep Shift explicit (<C-S-a>); otherwise Shift is in the character.
    if (/^[a-zA-Z]$/.test(key)) {
      if (e.shiftKey && ctrl) shift = 'S-';
      name = ctrl ? key.toLowerCase() : key;
    }
    return `<${ctrl ? 'C-' : ''}${alt ? 'A-' : ''}${meta ? 'D-' : ''}${shift}${name}>`;
  }

  const special = SPECIAL[key];
  if (!special) return null;
  const mods = `${ctrl ? 'C-' : ''}${alt ? 'A-' : ''}${meta ? 'D-' : ''}${e.shiftKey ? 'S-' : ''}`;
  return mods ? `<${mods}${special}>` : `<${special}>`;
}
