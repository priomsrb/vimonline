// Files and folders on the user's disk, opened through the File System Access API (Chromium).
//
// Each link is mounted at a path under /disk in Neovim's filesystem. Its contents are copied in
// when it's opened (or at startup, if permission is still granted); every write Neovim makes
// under the mount is written back to the disk through the stored handle.

import type { PreloadEntry } from '../nvim/shared';
import { LINKS, done, getAll, openDb } from './idb';

export interface DiskLink {
  /** Absolute path in Neovim, e.g. /disk/notes.txt or /disk/2/project */
  mount: string;
  kind: 'file' | 'dir';
  name: string;
  handle: FileSystemFileHandle | FileSystemDirectoryHandle;
}

/** Limits when copying a folder into Neovim. */
export const FOLDER_LIMITS = {
  skipDirs: new Set(['.git', 'node_modules', '.hg', '.svn', '__pycache__', '.venv', '.cache']),
  maxFiles: 5000,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
};

export interface ReadResult {
  entries: PreloadEntry[];
  skipped: string[];
}

type PermissionHandle = FileSystemHandle & {
  queryPermission(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
};
type MovableHandle = FileSystemHandle & { move?(dir: FileSystemDirectoryHandle, name: string): Promise<void> };

export const diskAccessSupported = typeof window !== 'undefined' && 'showOpenFilePicker' in window;

export class DiskLinks {
  private readonly links = new Map<string, DiskLink>();
  /** Content we just copied into Neovim; its echo back from the worker must not be written to disk. */
  private readonly suppress = new Map<string, Uint8Array>();

  async load(): Promise<DiskLink[]> {
    try {
      for (const l of await getAll<DiskLink>(LINKS)) this.links.set(l.mount, l);
    } catch (e) {
      console.warn('could not load disk links', e);
    }
    return [...this.links.values()];
  }

  all(): DiskLink[] {
    return [...this.links.values()];
  }

  /** Mount a handle under /disk (reusing the mount if it's the same file/folder as before). */
  async add(handle: FileSystemFileHandle | FileSystemDirectoryHandle): Promise<DiskLink> {
    for (const l of this.links.values()) {
      if (await l.handle.isSameEntry(handle)) return l;
    }
    const taken = (m: string) => [...this.links.keys()].some((k) => k === m || k.startsWith(m + '/') || m.startsWith(k + '/'));
    let mount = `/disk/${handle.name}`;
    for (let i = 2; taken(mount); i++) mount = `/disk/${i}/${handle.name}`;
    const link: DiskLink = { mount, kind: handle.kind === 'file' ? 'file' : 'dir', name: handle.name, handle };
    this.links.set(mount, link);
    const db = await openDb();
    const tx = db.transaction(LINKS, 'readwrite');
    tx.objectStore(LINKS).put(link);
    await done(tx);
    return link;
  }

  /** Is read/write permission granted? With `request`, ask (needs a recent user gesture). */
  async permitted(link: DiskLink, request: boolean): Promise<boolean> {
    const h = link.handle as unknown as PermissionHandle;
    if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
    if (!request) return false;
    return (await h.requestPermission({ mode: 'readwrite' })) === 'granted';
  }

  /** Read a link's contents for copying into Neovim. */
  async read(link: DiskLink): Promise<ReadResult> {
    const result: ReadResult = { entries: [], skipped: [] };
    if (link.kind === 'file') {
      const file = await (link.handle as FileSystemFileHandle).getFile();
      result.entries.push({ path: link.mount, data: new Uint8Array(await file.arrayBuffer()), mtime: file.lastModified });
      return result;
    }
    let files = 0;
    let total = 0;
    const walk = async (dir: FileSystemDirectoryHandle, path: string): Promise<void> => {
      result.entries.push({ path });
      for await (const entry of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        const p = `${path}/${entry.name}`;
        if (entry.kind === 'directory') {
          if (FOLDER_LIMITS.skipDirs.has(entry.name)) { result.skipped.push(p + '/'); continue; }
          await walk(entry as FileSystemDirectoryHandle, p);
          continue;
        }
        const file = await (entry as FileSystemFileHandle).getFile();
        if (files >= FOLDER_LIMITS.maxFiles || file.size > FOLDER_LIMITS.maxFileBytes
            || total + file.size > FOLDER_LIMITS.maxTotalBytes) {
          result.skipped.push(p);
          continue;
        }
        files++;
        total += file.size;
        result.entries.push({ path: p, data: new Uint8Array(await file.arrayBuffer()), mtime: file.lastModified });
      }
    };
    await walk(link.handle as FileSystemDirectoryHandle, link.mount);
    return result;
  }

  /** Expect these contents to come back from the worker; don't write them to disk. */
  expectEcho(entries: PreloadEntry[]): void {
    for (const e of entries) if (e.data) this.suppress.set(e.path, e.data);
  }

  owns(path: string): boolean {
    return !!this.find(path);
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    if (this.isEcho(path, data)) return;
    const target = this.find(path);
    if (!target) return;
    const { link, rel } = target;
    await this.ensurePermission(link);
    let fh: FileSystemFileHandle;
    if (link.kind === 'file') {
      if (rel.length) return; // e.g. a backup file next to a single linked file: not on disk
      fh = link.handle as FileSystemFileHandle;
    } else {
      const parent = await this.dirHandle(link, rel.slice(0, -1), true);
      fh = await parent.getFileHandle(rel[rel.length - 1], { create: true });
    }
    const w = await fh.createWritable();
    await w.write(data as Uint8Array<ArrayBuffer>);
    await w.close();
  }

  async mkdir(path: string): Promise<void> {
    const target = this.find(path);
    if (!target || target.link.kind !== 'dir' || !target.rel.length) return;
    await this.ensurePermission(target.link);
    await this.dirHandle(target.link, target.rel, true);
  }

  /** Delete a file or empty directory inside a linked folder. Linked files themselves are never deleted. */
  async remove(path: string): Promise<void> {
    this.suppress.delete(path);
    const target = this.find(path);
    if (!target || target.link.kind !== 'dir' || !target.rel.length) return;
    await this.ensurePermission(target.link);
    const parent = await this.dirHandle(target.link, target.rel.slice(0, -1), false);
    await parent.removeEntry(target.rel[target.rel.length - 1]);
  }

  /** Rename within linked folders. `data` is the file content (undefined for directories). */
  async rename(from: string, to: string, data?: Uint8Array): Promise<void> {
    const a = this.find(from);
    const b = this.find(to);
    if (a && b && a.link === b.link && a.link.kind === 'dir' && a.rel.length && b.rel.length) {
      const src = await this.handleAt(a.link, a.rel);
      const dest = await this.dirHandle(b.link, b.rel.slice(0, -1), true);
      const movable = src as MovableHandle | null;
      if (movable?.move) {
        await movable.move(dest, b.rel[b.rel.length - 1]);
        return;
      }
    }
    if (data && b) await this.write(to, data);
    if (a) await this.remove(from);
  }

  private isEcho(path: string, data: Uint8Array): boolean {
    const expected = this.suppress.get(path);
    if (!expected || data.length > expected.length) return false;
    for (let i = 0; i < data.length; i++) if (data[i] !== expected[i]) return false;
    // A partial write of a file being copied in chunks is a prefix; the last one matches fully.
    if (data.length === expected.length) this.suppress.delete(path);
    return true;
  }

  private async ensurePermission(link: DiskLink): Promise<void> {
    // Writes usually follow a keypress (:w<CR>), so a permission prompt can still be shown here.
    if (!(await this.permitted(link, true))) {
      throw new Error(`no permission to write ${link.name}; run :VimAnywhereReconnect`);
    }
  }

  private find(path: string): { link: DiskLink; rel: string[] } | null {
    let best: DiskLink | null = null;
    for (const l of this.links.values()) {
      if ((path === l.mount || path.startsWith(l.mount + '/')) && (!best || l.mount.length > best.mount.length)) best = l;
    }
    if (!best) return null;
    const rel = path.slice(best.mount.length).split('/').filter(Boolean);
    return { link: best, rel };
  }

  private async dirHandle(link: DiskLink, parts: string[], create: boolean): Promise<FileSystemDirectoryHandle> {
    let dir = link.handle as FileSystemDirectoryHandle;
    for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
    return dir;
  }

  private async handleAt(link: DiskLink, parts: string[]): Promise<FileSystemHandle | null> {
    const parent = await this.dirHandle(link, parts.slice(0, -1), false);
    const name = parts[parts.length - 1];
    try { return await parent.getFileHandle(name); } catch { /* not a file */ }
    try { return await parent.getDirectoryHandle(name); } catch { return null; }
  }
}
