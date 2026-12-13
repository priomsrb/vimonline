// The "Import your config" dialog (:VimOnlineConfigImport, the start screen's Import link), in two
// steps: run a terminal command that copies the config to the clipboard, then paste it. Finding
// ~/.config/nvim in a file picker means knowing where it is and showing hidden folders; a terminal
// knows already. Choosing or dropping a file still works.
//
// The command copies a base64 .tar.gz (`isArchiveText`) of whichever of the Neovim and Vim config
// paths exist, so a config split over lua/ modules comes over whole and nobody has to say which
// editor they use. That, or a dropped folder or archive, goes straight to the confirmation; pasted
// text of a single file is shown to check, with a Lua / Vim script choice, and a Continue button.

import type { ConfigCandidate } from './config';
import {
  ImportError, candidateFromArchiveText, candidateFromText, guessTextKind, isArchiveText, readDroppedFile,
  readDroppedFolder, type Dropped, type TextKind,
} from './import';
import { showDialog } from '../ui/dialog';
import { OS_LABEL, copyCommand, detectOs, type Os } from './copy-commands';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (string | Node)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

/** A numbered step. */
function step(n: number, title: string, ...content: Node[]): HTMLElement {
  return el('div', { className: 'import-step' },
    el('div', { className: 'import-step-n', textContent: String(n) }),
    el('div', { className: 'import-step-body' }, el('div', { className: 'import-step-title', textContent: title }), ...content));
}

/** A link-looking button. */
function linkButton(text: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', className: 'import-link', textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

/**
 * Ask for the user's config. Resolves with it, or null if they cancel. Pasting works anywhere in
 * the dialog; dropping works anywhere over it.
 */
export async function askForConfig(): Promise<ConfigCandidate | null> {
  let os: Os = detectOs();
  /** A folder or archive: once there is one, the dialog closes with it. */
  let archive: ConfigCandidate | null = null;
  /** The user picked Lua or Vim script themself: stop guessing. */
  let kindChosen = false;
  let continueBtn: HTMLButtonElement | undefined;

  // Step 1: the command, for this OS; links to the others.
  const code = el('code');
  const copy = el('button', { type: 'button', textContent: 'Copy', className: 'import-copy' });
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(code.textContent ?? '').then(
      () => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); },
      () => { getSelection()?.selectAllChildren(code); },
    );
  });
  const otherOs = el('p', { className: 'import-note' });
  const linuxNote = el('p', { className: 'import-note', textContent: 'It needs wl-copy (Wayland) or xclip (X11).' });
  const showCommand = () => {
    code.textContent = copyCommand(os);
    const others = (Object.keys(OS_LABEL) as Os[]).filter((o) => o !== os);
    otherOs.replaceChildren(`Not on ${OS_LABEL[os]}? `,
      ...others.flatMap((o, i) => [...(i ? [' · '] : []), linkButton(OS_LABEL[o], () => { os = o; showCommand(); })]));
    linuxNote.hidden = os !== 'linux';
  };
  showCommand();

  // Step 2: where to paste. A text box, so phones can paste too; it grows once it holds text.
  const coarse = matchMedia('(pointer: coarse)').matches;
  const mac = /mac|iphone|ipad/i.test(navigator.platform);
  const paste = el('textarea', {
    className: 'import-paste',
    placeholder: coarse ? 'Tap and hold here, then Paste' : `Press ${mac ? '⌘V' : 'Ctrl+V'} to paste`,
    spellcheck: false,
    rows: 2,
  });
  paste.setAttribute('aria-label', 'Your config');
  paste.setAttribute('autocapitalize', 'off');
  paste.setAttribute('autocomplete', 'off');
  const kind = el('select', { className: 'import-kind' },
    el('option', { value: 'init.lua', textContent: 'Lua (init.lua)' }),
    el('option', { value: 'vimrc', textContent: 'Vim script (.vimrc, init.vim)' }));
  kind.addEventListener('change', () => { kindChosen = true; });
  const kindRow = el('label', { className: 'import-kind-row' }, 'This is ', kind);
  const error = el('p', { className: 'import-error' });
  error.setAttribute('role', 'alert');

  const chooser = el('input', { type: 'file', hidden: true });
  const footer = el('p', { className: 'import-note import-footer' },
    'Or ', linkButton('choose a file', () => chooser.click()),
    ', or drop one here. Your config stays in this browser.');

  const update = () => {
    const text = !!paste.value.trim();
    paste.classList.toggle('filled', text);
    kindRow.hidden = !text;
    if (continueBtn) continueBtn.hidden = !text;
  };
  const fail = (e: unknown) => {
    error.textContent = e instanceof ImportError ? e.message : `Couldn't read that: ${e instanceof Error ? e.message : e}`;
  };
  const done = (c: ConfigCandidate) => { archive = c; continueBtn?.click(); };
  const setText = (text: string, guess?: TextKind) => {
    paste.value = text;
    if (!kindChosen) kind.value = guess ?? guessTextKind(text);
    update();
  };
  const setArchiveText = (text: string) => {
    error.textContent = 'Unpacking…';
    void candidateFromArchiveText(text).then(done, fail);
  };
  const took = (d: Dropped) => {
    error.textContent = '';
    if (d.type === 'config') { done(d.candidate); return; }
    if (d.named) kindChosen = false;
    setText(d.text, d.kind);
  };

  paste.addEventListener('input', () => {
    if (isArchiveText(paste.value)) { const t = paste.value; paste.value = ''; update(); setArchiveText(t); return; }
    error.textContent = '';
    if (!kindChosen && paste.value.trim()) kind.value = guessTextKind(paste.value);
    update();
  });
  chooser.addEventListener('change', () => {
    const f = chooser.files?.[0];
    chooser.value = '';
    if (!f) return;
    void f.arrayBuffer().then((b) => readDroppedFile(f.name, new Uint8Array(b))).then(took, fail);
  });

  const body = el('div', { className: 'import' },
    step(1, 'Copy your config to the clipboard',
      el('p', { className: 'import-step-text', textContent: 'Run this in a terminal. It copies your Neovim or Vim config (whichever you have) to your clipboard.' }),
      el('div', { className: 'import-cmd' }, code, copy),
      otherOs,
      linuxNote),
    step(2, 'Paste it here', paste, kindRow, error),
    footer,
    chooser,
  );

  const result = showDialog<boolean>({
    title: 'Import your config',
    body: [body],
    buttons: [
      { label: 'Cancel', value: false },
      { label: 'Continue', value: true, primary: true, ref: (b) => { continueBtn = b; } },
    ],
    cancelValue: false,
    // A phone would open its keyboard over the dialog.
    initialFocus: coarse ? undefined : paste,
  });
  update();

  // Paste anywhere in the dialog. A copied archive never goes into the text box (it can be megabytes).
  const box = body.closest('.dialog') as HTMLElement;
  box.addEventListener('paste', (e) => {
    const file = e.clipboardData?.files[0];
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (file) {
      e.preventDefault();
      void file.arrayBuffer().then((b) => readDroppedFile(file.name, new Uint8Array(b))).then(took, fail);
    } else if (isArchiveText(text)) {
      e.preventDefault();
      setArchiveText(text);
    } else if (e.target !== paste && text) {
      e.preventDefault();
      error.textContent = '';
      setText(text);
    }
  });

  // Drop anywhere over the dialog (and not onto the editor behind it, which would open the file).
  const backdrop = body.closest('.dialog-backdrop') as HTMLElement;
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  for (const type of ['dragenter', 'dragover', 'dragleave'] as const) {
    backdrop.addEventListener(type, (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (type !== 'dragleave') e.dataTransfer!.dropEffect = 'copy';
      paste.classList.toggle('over', type !== 'dragleave');
    });
  }
  backdrop.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    paste.classList.remove('over');
    const item = [...e.dataTransfer!.items].find((i) => i.kind === 'file');
    if (!item) return;
    // All of these must be asked for before the handler returns.
    const handle = (item as HandleItem).getAsFileSystemHandle?.() ?? Promise.resolve(null);
    const entry = item.webkitGetAsEntry?.() ?? null;
    const file = item.getAsFile();
    error.textContent = 'Reading…';
    void (async (): Promise<Dropped> => {
      const h = await handle.catch(() => null);
      if (h?.kind === 'directory' || entry?.isDirectory) {
        return {
          type: 'config',
          candidate: await readDroppedFolder(
            h?.kind === 'directory' ? h as FileSystemDirectoryHandle : null,
            entry?.isDirectory ? entry as FileSystemDirectoryEntry : null,
          ),
        };
      }
      if (!file) throw new ImportError('Couldn\'t read the dropped item.');
      return readDroppedFile(file.name, new Uint8Array(await file.arrayBuffer()));
    })().then(took, fail);
  });

  if (!(await result)) return null;
  return archive ?? candidateFromText(paste.value, kind.value as TextKind);
}
