// Persists Neovim's /home/user tree (config, plugins, shada, files saved in the browser)
// in IndexedDB. Changes arrive from the worker as they happen and are written in batches.

import type { PreloadEntry } from '../nvim/shared';
import { FILES, done, getAll, openDb, promisify, under } from './idb';

interface FileRecord {
  path: string;
  data?: Uint8Array;
  mtime?: number;
}

type Op =
  | { kind: 'put'; path: string; data?: Uint8Array; mtime?: number }
  | { kind: 'delete'; path: string }
  | { kind: 'delete-tree'; path: string }
  | { kind: 'move-dir'; from: string; to: string };

export class HomeStore {
  private queue: Op[] = [];
  private flushing: Promise<void> | null = null;
  private timer = 0;
  /** A background save failed (the writes in it are lost). */
  onError: (e: unknown) => void = (e) => console.error('saving files failed', e);

  /** Everything stored, ready to preload into Neovim. */
  async load(): Promise<PreloadEntry[]> {
    const records = await getAll<FileRecord>(FILES);
    // Directories first so parents exist; then files.
    return records.sort((a, b) => Number(!!a.data) - Number(!!b.data) || a.path.localeCompare(b.path));
  }

  writeFile(path: string, data: Uint8Array, mtime = Date.now()): void {
    this.push({ kind: 'put', path, data, mtime });
  }

  mkdir(path: string): void {
    this.push({ kind: 'put', path });
  }

  remove(path: string): void {
    this.push({ kind: 'delete', path });
  }

  /** Remove a directory and everything under it. */
  removeTree(path: string): void {
    this.push({ kind: 'delete', path });
    this.push({ kind: 'delete-tree', path });
  }

  /** Move a directory and everything under it. */
  moveDir(from: string, to: string): void {
    this.push({ kind: 'move-dir', from, to });
  }

  /** Resolves when everything queued so far is stored. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    while (this.queue.length || this.flushing) {
      if (!this.flushing) this.flushing = this.drain().finally(() => (this.flushing = null));
      await this.flushing;
    }
  }

  /** Delete everything (used by "start fresh"). */
  async clear(): Promise<void> {
    await this.flush();
    const db = await openDb();
    const tx = db.transaction(FILES, 'readwrite');
    tx.objectStore(FILES).clear();
    await done(tx);
  }

  private push(op: Op): void {
    this.queue.push(op);
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush().catch((e) => this.onError(e)), 50);
  }

  private async drain(): Promise<void> {
    const db = await openDb();
    while (this.queue.length) {
      // Simple puts/deletes go in one transaction; directory moves need reads, so each gets its own.
      const batch: Op[] = [];
      while (this.queue.length && this.queue[0].kind !== 'move-dir') batch.push(this.queue.shift()!);
      if (batch.length) {
        const tx = db.transaction(FILES, 'readwrite');
        const store = tx.objectStore(FILES);
        for (const op of batch) {
          if (op.kind === 'put') store.put({ path: op.path, data: op.data, mtime: op.mtime } satisfies FileRecord);
          else if (op.kind === 'delete') store.delete(op.path);
          else if (op.kind === 'delete-tree') store.delete(under(op.path));
        }
        await done(tx);
      }
      const next = this.queue[0];
      if (next?.kind === 'move-dir') {
        this.queue.shift();
        await this.moveDirNow(db, next.from, next.to);
      }
    }
  }

  private async moveDirNow(db: IDBDatabase, from: string, to: string): Promise<void> {
    const tx = db.transaction(FILES, 'readwrite');
    const store = tx.objectStore(FILES);
    const records = [
      ...((await promisify(store.getAll(IDBKeyRange.only(from)))) as FileRecord[]),
      ...((await promisify(store.getAll(under(from)))) as FileRecord[]),
    ];
    for (const r of records) {
      store.delete(r.path);
      store.put({ ...r, path: to + r.path.slice(from.length) });
    }
    await done(tx);
  }
}
