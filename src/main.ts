import './style.css';
import { Editor } from './editor';
import { keyboardLockSupported } from './browser/shortcuts';
import { Hint } from './ui/hint';

const root = document.getElementById('editor')!;
const statusEl = document.getElementById('status')!;
const KEYS_HINT_DISMISSED = 'vimanywhere.keysHintDismissed';

function showStatus(text: string | null, isError = false): void {
  statusEl.hidden = text === null;
  statusEl.textContent = text ?? '';
  statusEl.classList.toggle('error', isError);
}

function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode etc. */ }
}

/** Explain which keys the browser keeps in the current mode, and what to do instead. */
function showKeysHint(editor: Editor, hint: Hint): void {
  const s = editor.shortcuts;
  const aliases = s.describeAliases();
  const aliasLine = aliases.length
    ? `Use ${aliases.join(', ')} instead.`
    : 'Key aliases are off (g:vimanywhere_key_aliases is empty).';
  const lines: string[] = [];
  const actions = [];
  switch (s.mode) {
    case 'app':
      lines.push('Installed app: every key goes to Neovim, including Ctrl+W, Ctrl+T and Ctrl+N.');
      break;
    case 'locked':
      lines.push('Fullscreen: every key goes to Neovim. Hold Esc to leave fullscreen (or press F11).');
      break;
    case 'fullscreen':
    case 'tab':
      lines.push('Your browser keeps Ctrl+W, Ctrl+T and Ctrl+N for itself here. ' + aliasLine);
      if (keyboardLockSupported && s.mode === 'tab') {
        lines.push('To get every key, go fullscreen (F11) or install VimAnywhere as an app.');
        actions.push({ label: 'Go fullscreen', run: () => editor.toggleFullscreen() });
      }
      break;
  }
  hint.show(lines, actions, () => {
    storageSet(KEYS_HINT_DISMISSED, '1');
    editor.focus();
  });
}

if (!crossOriginIsolated) {
  showStatus(
    'This page is not cross-origin isolated, so Neovim cannot run. ' +
    'Serve it with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
    true,
  );
} else {
  let hint: Hint;
  const editor = new Editor(root, {
    onStatus: (s) => showStatus(s),
    onCommand: (name) => {
      if (name === 'keys') showKeysHint(editor, hint);
    },
  });
  hint = new Hint(document.body);
  editor.start()
    .then(() => {
      if (editor.shortcuts.reservedKeysLost && !storageGet(KEYS_HINT_DISMISSED)) showKeysHint(editor, hint);
    })
    .catch((e) => {
      console.error(e);
      showStatus(`Neovim failed to start: ${e?.message ?? e}`, true);
    });
  // Handy for debugging from the devtools console.
  (window as unknown as { editor: Editor }).editor = editor;
}
