// Getting files in and out of the editor: drag & drop, open/save pickers, downloads,
// and reconnecting to disk files after a reload.
//
// - With the File System Access API (Chromium), files and folders stay linked to the disk:
//   they're mounted under /disk and :w writes back to the original.
// - Otherwise (Firefox, Safari), files are copied into browser storage under ~/files and
//   :w saves there; :VimOnlineDownload saves a copy to the downloads folder.

import type { NvimClient } from '../nvim/client';
import type { PreloadEntry } from '../nvim/shared';
import { DiskLinks, diskAccessSupported, type DiskLink } from '../storage/disk-links';
import { writeIntoNvim } from './inject';
import { readEntryTree, readHandleTree } from './read-tree';
import { showDialog } from '../ui/dialog';
import { configKindOfFile, configKindOfFolder, type ConfigCandidate } from '../config/config';

export const BROWSER_FILES_DIR = '/home/user/files';

type DroppedHandle = FileSystemFileHandle | FileSystemDirectoryHandle;
type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

declare global {
  interface Window {
    showOpenFilePicker?(o?: { multiple?: boolean }): Promise<FileSystemFileHandle[]>;
    showDirectoryPicker?(o?: { mode?: 'read' | 'readwrite' }): Promise<FileSystemDirectoryHandle>;
    showSaveFilePicker?(o?: { suggestedName?: string }): Promise<FileSystemFileHandle>;
  }
}

/** Pick a path in ~/files that doesn't clash with a different existing file. Returns the path. */
const PICK_PATH_LUA = `
local dir, name, size, hash, is_dir = ...
local base, ext = name:match('^(.-)(%.[^.]*)$')
if not base or base == '' then base, ext = name, '' end
local function same(path)
  if is_dir or vim.fn.getfsize(path) ~= size then return false end
  local fh = io.open(path, 'rb')
  if not fh then return false end
  local cur = fh:read('*a')
  fh:close()
  local ok, h = pcall(vim.fn.sha256, cur)
  return ok and h == hash
end
local path = dir .. '/' .. name
local i = 2
while vim.uv.fs_stat(path) and not same(path) do
  path = dir .. '/' .. base .. '-' .. i .. ext
  i = i + 1
end
return path
`;

const OPEN_LUA = `
local paths = ...
for i, p in ipairs(paths) do
  -- Opening a folder makes it the working directory, so :e newfile lands inside it.
  if i == 1 and vim.fn.isdirectory(p) == 1 then
    vim.cmd.cd(vim.fn.fnameescape(p))
  end
  local cmd = i == 1 and 'edit' or 'badd'
  vim.cmd(cmd .. ' ' .. vim.fn.fnameescape(p))
end
`;

const BUFFER_TEXT_LUA = `
local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
local nl = ({ unix = '\\n', dos = '\\r\\n', mac = '\\r' })[vim.bo.fileformat] or '\\n'
local text = table.concat(lines, nl)
if vim.bo.eol or vim.bo.fixeol then text = text .. nl end
local name = vim.fn.expand('%:t')
return { name ~= '' and name or 'untitled.txt', text }
`;

export class FileManager {
  /** Disk links whose permission must be re-granted after a reload. */
  private pending: DiskLink[] = [];
  onPendingChange: (count: number) => void = () => {};
  /** A config was dropped: apply it (and restart), open it as a normal file, or do nothing. */
  onConfigCandidate?: (c: ConfigCandidate) => Promise<'apply' | 'open' | 'cancel'>;

  constructor(
    private readonly nvim: NvimClient,
    private readonly links: DiskLinks,
    private readonly message: (text: string, error?: boolean) => void,
  ) {}

  /** Disk links that need permission again (from preloadDiskLinks). */
  setPending(links: DiskLink[]): void {
    this.pending = links;
    this.onPendingChange(links.length);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Ask again for permission to the disk files from earlier sessions. Needs a user gesture. */
  async reconnect(): Promise<void> {
    const waiting = this.pending;
    this.pending = [];
    const done: string[] = [];
    for (const link of waiting) {
      try {
        if (!(await this.links.permitted(link, true))) { this.pending.push(link); continue; }
        await this.copyIn(link);
        done.push(link.mount);
      } catch (e) {
        console.warn(`reconnect ${link.mount} failed`, e);
        this.pending.push(link);
      }
    }
    this.onPendingChange(this.pending.length);
    const ok = done.length;
    if (ok) await this.markReconnected(done);
    const left = this.pending.length ? ` ${this.pending.length} still need permission.` : '';
    this.message(`Reconnected ${ok} disk ${ok === 1 ? 'item' : 'items'}.${left}`);
  }

  // --- Drag & drop ----------------------------------------------------------------------

  /** Handle a drop. Must be called synchronously from the drop event handler. */
  handleDrop(dt: DataTransfer): void {
    const items = [...dt.items].filter((i) => i.kind === 'file');
    // Both of these must be requested before the event handler returns.
    const handles = items.map((i) => (i as HandleItem).getAsFileSystemHandle?.() ?? null);
    const entries = items.map((i) => i.webkitGetAsEntry?.() ?? null);
    const files = items.map((i) => i.getAsFile());
    void (async () => {
      // A single dropped .vimrc / init.lua / config folder: offer to use it as the config.
      if (items.length === 1 && this.onConfigCandidate) {
        try {
          const handle = (await handles[0]) as DroppedHandle | null;
          const candidate = await configCandidate(handle, entries[0], files[0]);
          if (candidate) {
            const choice = await this.onConfigCandidate(candidate);
            if (choice !== 'open') return; // applied (the page reloads) or cancelled
          }
        } catch (e) {
          this.message(`Could not read the dropped config: ${errorText(e)}`, true);
          return;
        }
      }
      const opened: string[] = [];
      for (let i = 0; i < items.length; i++) {
        try {
          const handle = (await handles[i]) as DroppedHandle | null;
          if (handle && diskAccessSupported) {
            opened.push(await this.openHandle(handle));
          } else if (entries[i]?.isDirectory) {
            opened.push(await this.copyEntryToBrowser(entries[i] as FileSystemDirectoryEntry));
          } else if (files[i]) {
            opened.push(await this.copyFileToBrowser(files[i]!));
          }
        } catch (e) {
          this.message(`Could not open ${files[i]?.name ?? 'dropped item'}: ${errorText(e)}`, true);
        }
      }
      await this.open(opened);
    })();
  }

  // --- Commands -------------------------------------------------------------------------

  async openFiles(): Promise<void> {
    if (window.showOpenFilePicker) {
      const handles = await window.showOpenFilePicker({ multiple: true }).catch(ignoreAbort);
      if (!handles) return;
      const paths = [];
      for (const h of handles) paths.push(await this.openHandle(h));
      await this.open(paths);
      return;
    }
    const files = await pickWithInput({ multiple: true });
    const paths = [];
    for (const f of files) paths.push(await this.copyFileToBrowser(f));
    await this.open(paths);
  }

  /** Open files handed over by the OS ("Open with" the installed app). */
  async openHandles(handles: FileSystemHandle[]): Promise<void> {
    const paths = [];
    for (const h of handles) paths.push(await this.openHandle(h as DroppedHandle));
    await this.open(paths);
  }

  async openFolder(): Promise<void> {
    if (window.showDirectoryPicker) {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' }).catch(ignoreAbort);
      if (handle) await this.open([await this.openHandle(handle)]);
      return;
    }
    const files = await pickWithInput({ directory: true });
    if (!files.length) return;
    const root = files[0].webkitRelativePath.split('/')[0];
    const dir = await this.freePath(BROWSER_FILES_DIR, root, new Uint8Array(), true);
    const entries: PreloadEntry[] = [];
    for (const f of files) {
      const rel = f.webkitRelativePath.split('/').slice(1).join('/');
      entries.push({ path: `${dir}/${rel}`, data: new Uint8Array(await f.arrayBuffer()) });
    }
    await writeIntoNvim(this.nvim, entries);
    await this.open([dir]);
  }

  /** Save the current buffer to a new file on disk (or download it without disk access). */
  async saveAs(): Promise<void> {
    const [name] = await this.nvim.lua<[string, string]>(BUFFER_TEXT_LUA);
    if (!window.showSaveFilePicker) {
      await this.download();
      return;
    }
    const handle = await window.showSaveFilePicker({ suggestedName: name }).catch(ignoreAbort);
    if (!handle) return;
    const link = await this.links.add(handle);
    await this.nvim.lua(`vim.cmd('saveas! ' .. vim.fn.fnameescape(...))`, [link.mount]);
    this.message(`Saved as ${handle.name} (linked to your disk: :w writes there)`);
  }

  async download(): Promise<void> {
    const [name, text] = await this.nvim.lua<[string, string]>(BUFFER_TEXT_LUA);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // --- Internals ------------------------------------------------------------------------

  /** Link a disk handle, copy its contents in, return the path to open. */
  private async openHandle(handle: DroppedHandle): Promise<string> {
    const link = await this.links.add(handle);
    // Asking needs a user gesture, which files opened from the OS don't come with.
    if (!(await this.links.permitted(link, true).catch(() => false))) {
      // Read-only access still works for opening; writing will ask again.
      this.message(`${handle.name}: no permission to save changes back to disk yet.`);
    }
    await this.copyIn(link);
    if (this.pending.some((l) => l.mount === link.mount)) {
      this.pending = this.pending.filter((l) => l.mount !== link.mount);
      this.onPendingChange(this.pending.length);
      await this.markReconnected([link.mount]);
    }
    return link.mount;
  }

  /** Let Neovim reload buffers that were waiting for these mounts (see session.lua). */
  private async markReconnected(mounts: string[]): Promise<void> {
    await this.nvim.lua(
      'if VimOnline and VimOnline.session then VimOnline.session.reconnected(...) end',
      [mounts],
    );
    await this.nvim.request('nvim_command', ['silent! checktime']);
  }

  private async copyIn(link: DiskLink): Promise<void> {
    const { entries, skipped } = await this.links.read(link);
    this.links.expectEcho(entries);
    await writeIntoNvim(this.nvim, entries);
    if (skipped.length) {
      this.message(`${link.name}: skipped ${skipped.length} large or ignored items (e.g. ${skipped[0].slice(link.mount.length + 1)})`);
    }
  }

  private async copyFileToBrowser(file: File): Promise<string> {
    const data = new Uint8Array(await file.arrayBuffer());
    const path = await this.freePath(BROWSER_FILES_DIR, file.name, data, false);
    await writeIntoNvim(this.nvim, [{ path, data }]);
    return path;
  }

  private async copyEntryToBrowser(dirEntry: FileSystemDirectoryEntry): Promise<string> {
    const root = await this.freePath(BROWSER_FILES_DIR, dirEntry.name, new Uint8Array(), true);
    const entries: PreloadEntry[] = [{ path: root }];
    const walk = async (dir: FileSystemDirectoryEntry, path: string): Promise<void> => {
      const reader = dir.createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) {
          const p = `${path}/${e.name}`;
          if (e.isDirectory) {
            entries.push({ path: p });
            await walk(e as FileSystemDirectoryEntry, p);
          } else {
            const f = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
            entries.push({ path: p, data: new Uint8Array(await f.arrayBuffer()) });
          }
        }
      }
    };
    await walk(dirEntry, root);
    await writeIntoNvim(this.nvim, entries);
    return root;
  }

  private async freePath(dir: string, name: string, data: Uint8Array, isDir: boolean): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
    const hash = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    return this.nvim.lua<string>(PICK_PATH_LUA, [dir, name, data.length, hash, isDir]);
  }

  private async open(paths: string[]): Promise<void> {
    if (!paths.length) return;
    await this.nvim.lua(OPEN_LUA, [paths]);
    // Copies (Firefox, Safari: no File System Access API) can't be saved back to the original.
    const copies = paths.filter((p) => p.startsWith(`${BROWSER_FILES_DIR}/`));
    if (copies.length) {
      const what = copies.length === 1 ? `${copies[0].split('/').pop()} is a copy` : `${copies.length} items are copies`;
      this.message(`${what} in the browser: :w won't change the original. :VimOnlineDownload saves it to your computer.`);
    }
  }
}

/** If a dropped item is a Vim/Neovim config (file or folder), read it. */
async function configCandidate(
  handle: DroppedHandle | null,
  entry: FileSystemEntry | null,
  file: File | null,
): Promise<ConfigCandidate | null> {
  const name = handle?.name ?? entry?.name ?? file?.name ?? '';
  const isDir = handle ? handle.kind === 'directory' : !!entry?.isDirectory;
  if (!isDir) {
    const kind = configKindOfFile(name);
    if (!kind) return null;
    const data = handle
      ? new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer())
      : new Uint8Array(await file!.arrayBuffer());
    const main = { rel: name, data };
    return { kind, name, files: [main], main };
  }
  // Only read the folder if its top level looks like a config, so dropping a project stays fast.
  const top = handle
    ? await topLevelNames(handle as FileSystemDirectoryHandle)
    : await topLevelEntryNames(entry as FileSystemDirectoryEntry);
  if (!configKindOfFolder(name, top)) return null;
  const files = handle
    ? await readHandleTree(handle as FileSystemDirectoryHandle)
    : await readEntryTree(entry as FileSystemDirectoryEntry);
  const found = configKindOfFolder(name, files.map((f) => f.rel));
  const main = found && files.find((f) => f.rel === found.main);
  if (!found || !main) return null;
  return { kind: found.kind, name: name + '/', files, main };
}

async function topLevelNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const e of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
    if (e.kind === 'file') names.push(e.name);
  }
  return names;
}

async function topLevelEntryNames(dir: FileSystemDirectoryEntry): Promise<string[]> {
  const reader = dir.createReader();
  const names: string[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) return names;
    for (const e of batch) if (e.isFile) names.push(e.name);
  }
}

/**
 * Before Neovim starts: read every disk link we still have permission for.
 * The rest wait for :VimOnlineReconnect (a permission prompt needs a click).
 */
export async function preloadDiskLinks(links: DiskLinks): Promise<{ entries: PreloadEntry[]; pending: DiskLink[] }> {
  const entries: PreloadEntry[] = [];
  const pending: DiskLink[] = [];
  for (const link of await links.load()) {
    try {
      if (await links.permitted(link, false)) entries.push(...(await links.read(link)).entries);
      else pending.push(link);
    } catch (e) {
      console.warn(`could not read ${link.mount}`, e);
      pending.push(link);
    }
  }
  // Empty placeholder folders, so a restored session can still :cd into them.
  for (const link of pending) if (link.kind === 'dir') entries.push({ path: link.mount });
  return { entries, pending };
}

/**
 * WebKit (Safari, and every browser on iOS) opens a file input only from inside a click or
 * keypress handler. Firefox and Chromium also accept a recent keypress (transient activation).
 */
const needsClickForPicker = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Android/.test(navigator.userAgent);

/**
 * The <input type=file> picker, for browsers without the File System Access API. The command
 * reaches the page over RPC, outside the keypress that ran it: Safari silently ignores the
 * input's click() then, so there a button click opens it.
 */
function pickWithInput(opts: { multiple?: boolean; directory?: boolean }): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !!opts.multiple;
    if (opts.directory) input.webkitdirectory = true;
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    if (!needsClickForPicker) {
      input.click();
      return;
    }
    const what = opts.directory ? 'a folder' : opts.multiple ? 'files' : 'a file';
    void showDialog({
      title: opts.directory ? 'Open a folder' : 'Open files',
      body: [`Choose ${what} from your computer. They are copied into the browser's storage (under ~/files).`],
      buttons: [
        { label: 'Cancel', value: false },
        { label: opts.directory ? 'Choose folder…' : 'Choose files…', value: true, primary: true, action: () => input.click() },
      ],
      cancelValue: false,
    }).then((chose) => { if (!chose) resolve([]); });
  });
}

function ignoreAbort(e: unknown): null {
  if (e instanceof DOMException && e.name === 'AbortError') return null;
  throw e;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
