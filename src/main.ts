import './style.css';
import { Editor } from './editor';

const root = document.getElementById('editor')!;
const statusEl = document.getElementById('status')!;

function showStatus(text: string | null, isError = false): void {
  statusEl.hidden = text === null;
  statusEl.textContent = text ?? '';
  statusEl.classList.toggle('error', isError);
}

if (!crossOriginIsolated) {
  showStatus(
    'This page is not cross-origin isolated, so Neovim cannot run. ' +
    'Serve it with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
    true,
  );
} else {
  const editor = new Editor(root, { onStatus: (s) => showStatus(s) });
  editor.start().catch((e) => {
    console.error(e);
    showStatus(`Neovim failed to start: ${e?.message ?? e}`, true);
  });
  // Handy for debugging from the devtools console.
  (window as unknown as { editor: Editor }).editor = editor;
}
