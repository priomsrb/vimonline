// The "Import your config" dialog (:VimOnlineConfigImport, the start screen's Import link): drop
// or choose the config, or copy it with a terminal command and paste it. Finding ~/.config/nvim in
// a file picker means knowing where it is and showing hidden folders; a terminal knows already.
//
// The folder commands copy a base64 .tar.gz (`isArchiveText`), so a config split over lua/ modules
// comes over whole; the single-file ones copy plain text, which the dialog shows to check.

import type { ConfigCandidate } from './config';
import { KIND_LABEL } from './config';
import {
  ImportError, candidateFromArchiveText, candidateFromText, guessTextKind, isArchiveText, readDroppedFile,
  readDroppedFolder, type Dropped, type TextKind,
} from './import';
import { showDialog } from '../ui/dialog';
import { FLAVOR_LABEL, OS_LABEL, copyCommands, detectOs, type Flavor } from './copy-commands';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (string | Node)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

/** A row of toggle buttons; calls `onPick` with the chosen value. */
function segmented<T extends string>(label: string, options: Record<T, string>, value: T, onPick: (v: T) => void): HTMLElement {
  const group = el('div', { className: 'import-segmented' });
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  const buttons = (Object.keys(options) as T[]).map((v) => {
    const b = el('button', { type: 'button', textContent: options[v] });
    b.dataset.value = v;
    b.addEventListener('click', () => {
      for (const o of buttons) o.setAttribute('aria-pressed', String(o === b));
      onPick(v);
    });
    b.setAttribute('aria-pressed', String(v === value));
    return b;
  });
  group.append(...buttons);
  return group;
}

/** A command with a Copy button. */
function commandBlock(): { root: HTMLElement; label: HTMLElement; set(cmd: string): void } {
  const label = el('div', { className: 'import-cmd-label' });
  const code = el('code');
  const copy = el('button', { type: 'button', textContent: 'Copy', className: 'import-copy' });
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(code.textContent ?? '').then(
      () => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); },
      () => { getSelection()?.selectAllChildren(code); },
    );
  });
  const root = el('div', {}, label, el('div', { className: 'import-cmd' }, code, copy));
  return { root, label, set: (cmd) => { code.textContent = cmd; } };
}

type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

/**
 * Ask for the user's config. Resolves with it, or null if they cancel. Pasting works anywhere in
 * the dialog; dropping works anywhere over it.
 */
export async function askForConfig(): Promise<ConfigCandidate | null> {
  let os = detectOs();
  let flavor: Flavor = 'nvim';
  /** A folder or archive: shown as a summary instead of the text box. */
  let archive: ConfigCandidate | null = null;
  /** The user picked Lua or Vim script themself: stop guessing. */
  let kindChosen = false;
  let continueBtn: HTMLButtonElement | undefined;

  const folderCmd = commandBlock();
  const fileCmd = commandBlock();
  const linuxNote = el('p', {
    className: 'import-note',
    textContent: 'These need wl-copy (Wayland) or xclip (X11).',
  });
  const showCommands = () => {
    const c = copyCommands(os, flavor);
    folderCmd.label.textContent = 'Your whole config (recommended):';
    folderCmd.set(c.folder);
    fileCmd.label.textContent = `Just your ${c.fileName}:`;
    fileCmd.set(c.file);
    linuxNote.hidden = os !== 'linux';
  };
  showCommands();

  const chooser = el('input', { type: 'file', hidden: true });
  const chooseBtn = el('button', { type: 'button', textContent: 'Choose a file…' });
  chooseBtn.addEventListener('click', () => chooser.click());
  const drop = el('div', { className: 'import-drop' },
    el('span', { textContent: 'Drop your init.lua, .vimrc or config folder here, or ' }), chooseBtn);

  const paste = el('textarea', {
    className: 'import-paste',
    placeholder: 'Paste the copied config here',
    spellcheck: false,
    rows: 8,
  });
  paste.setAttribute('aria-label', 'Your config');
  paste.setAttribute('autocapitalize', 'off');
  paste.setAttribute('autocomplete', 'off');
  const kind = el('select', { className: 'import-kind' },
    el('option', { value: 'init.lua', textContent: 'Lua (init.lua)' }),
    el('option', { value: 'vimrc', textContent: 'Vim script (.vimrc, init.vim)' }));
  kind.addEventListener('change', () => { kindChosen = true; });
  const kindRow = el('label', { className: 'import-kind-row' }, 'This is ', kind);
  const summary = el('div', { className: 'import-summary' });
  const summaryText = el('span');
  const clear = el('button', { type: 'button', textContent: 'Clear' });
  summary.append(summaryText, clear);
  const error = el('p', { className: 'import-error' });
  error.setAttribute('role', 'alert');

  const update = () => {
    summary.hidden = !archive;
    paste.hidden = !!archive;
    kindRow.hidden = !!archive || !paste.value.trim();
    if (archive) {
      const n = archive.files.length;
      summaryText.textContent = `Found ${KIND_LABEL[archive.kind]}: ${n} ${n === 1 ? 'file' : 'files'}, starting with ${archive.main.rel}.`;
    }
    if (continueBtn) continueBtn.disabled = !archive && !paste.value.trim();
  };
  const fail = (e: unknown) => {
    error.textContent = e instanceof ImportError ? e.message : `Couldn't read that: ${e instanceof Error ? e.message : e}`;
  };
  const setText = (text: string, guess?: TextKind) => {
    archive = null;
    paste.value = text;
    if (!kindChosen) kind.value = guess ?? guessTextKind(text, flavor === 'vim' ? 'vimrc' : 'init.lua');
    update();
  };
  const setArchiveText = (text: string) => {
    error.textContent = 'Unpacking…';
    void candidateFromArchiveText(text).then((c) => { archive = c; error.textContent = ''; update(); }, fail);
  };
  const took = (d: Dropped) => {
    error.textContent = '';
    if (d.type === 'config') { archive = d.candidate; update(); return; }
    if (d.named) kindChosen = false;
    setText(d.text, d.kind);
  };
  clear.addEventListener('click', () => { archive = null; error.textContent = ''; update(); paste.focus(); });

  paste.addEventListener('input', () => {
    if (isArchiveText(paste.value)) { const t = paste.value; paste.value = ''; setArchiveText(t); return; }
    error.textContent = '';
    if (!kindChosen && paste.value.trim()) kind.value = guessTextKind(paste.value, flavor === 'vim' ? 'vimrc' : 'init.lua');
    update();
  });
  chooser.addEventListener('change', () => {
    const f = chooser.files?.[0];
    chooser.value = '';
    if (!f) return;
    void f.arrayBuffer().then((b) => readDroppedFile(f.name, new Uint8Array(b))).then(took, fail);
  });

  const body = el('div', { className: 'import' },
    el('p', { textContent: 'Bring over your Neovim or Vim config. It stays in this browser.' }),
    drop,
    el('h3', { textContent: 'Or copy it from a terminal and paste it here' }),
    el('div', { className: 'import-tabs' },
      segmented('Operating system', OS_LABEL, os, (v) => { os = v; showCommands(); }),
      segmented('Editor', FLAVOR_LABEL, flavor, (v) => {
        flavor = v;
        showCommands();
      })),
    folderCmd.root,
    fileCmd.root,
    linuxNote,
    paste,
    summary,
    kindRow,
    error,
    chooser,
  );
  update();

  const coarse = matchMedia('(pointer: coarse)').matches;
  const result = showDialog<boolean>({
    title: 'Import your config',
    body: [body],
    buttons: [
      { label: 'Cancel', value: false },
      { label: 'Continue', value: true, primary: true, ref: (b) => { continueBtn = b; b.disabled = true; } },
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
      drop.classList.toggle('over', type !== 'dragleave');
    });
  }
  backdrop.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('over');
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
