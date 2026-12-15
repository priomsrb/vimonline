// Files dropped on the about page, kept until the editor (a fresh load of the page) opens them, and a config
// imported there (its import dialog), kept until the editor installs it.
// Disk handles where the browser gives them (Chromium: opened as disk links, :w writes back);
// otherwise the files themselves, read before the page reloads. Both survive in IndexedDB.
//
// A database of its own, beside the user's own profile's: the about page belongs to that profile.
// Profile ids never start with '.', so the name can't be a profile's, and :VimOnlineClearAll (which
// deletes `vimonline@*`) removes it too.

import type { ConfigCandidate } from '../config/config';
import { dbNameOf } from './profile';

/** clear-all.ts deletes it by name too: not every browser can list databases. */
export const DROPPED_DB_NAME = `${dbNameOf('')}@.dropped`;
const STORE = 'items';
/** Older than this, a drop is stale (the editor never started): don't open it out of the blue. */
const MAX_AGE_MS = 10 * 60_000;

export type DroppedItem =
  | { kind: 'handle'; handle: FileSystemFileHandle | FileSystemDirectoryHandle }
  | { kind: 'file'; file: File }
  /** A folder without disk access: its files, by path under the folder. */
  | { kind: 'folder'; name: string; files: { path: string; file: File }[] };

interface Saved { items: DroppedItem[]; at: number }

type HandleItem = DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> };

/**
 * Read a drop's items. Must be called synchronously from the drop event handler: the browser only
 * hands them over during the event.
 */
export function readDrop(dt: DataTransfer, diskAccess: boolean): Promise<DroppedItem[]> {
  const items = [...dt.items].filter((i) => i.kind === 'file');
  const handles = items.map((i) => (diskAccess ? (i as HandleItem).getAsFileSystemHandle?.() : null) ?? null);
  const entries = items.map((i) => i.webkitGetAsEntry?.() ?? null);
  const files = items.map((i) => i.getAsFile());
  return (async () => {
    const out: DroppedItem[] = [];
    for (let i = 0; i < items.length; i++) {
      const handle = await Promise.resolve(handles[i]).catch(() => null);
      if (handle && (handle.kind === 'file' || handle.kind === 'directory')) {
        out.push({ kind: 'handle', handle: handle as FileSystemFileHandle | FileSystemDirectoryHandle });
      } else if (entries[i]?.isDirectory) {
        const dir = entries[i] as FileSystemDirectoryEntry;
        out.push({ kind: 'folder', name: dir.name, files: await readFolder(dir) });
      } else if (files[i]) {
        out.push({ kind: 'file', file: files[i]! });
      }
    }
    return out;
  })();
}

async function readFolder(root: FileSystemDirectoryEntry): Promise<{ path: string; file: File }[]> {
  const out: { path: string; file: File }[] = [];
  const walk = async (dir: FileSystemDirectoryEntry, path: string): Promise<void> => {
    const reader = dir.createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) {
        const p = path ? `${path}/${e.name}` : e.name;
        if (e.isDirectory) await walk(e as FileSystemDirectoryEntry, p);
        else out.push({ path: p, file: await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)) });
      }
    }
  };
  await walk(root, '');
  return out;
}

export async function saveDropped(items: DroppedItem[]): Promise<void> {
  await put('drop', { items, at: Date.now() } satisfies Saved);
}

/** The items dropped on the about page, once: they're removed as they're read. */
export async function takeDropped(): Promise<DroppedItem[]> {
  const saved = await take<Saved>('drop');
  return saved && Date.now() - saved.at < MAX_AGE_MS ? saved.items : [];
}

interface SavedConfig { config: ConfigCandidate; at: number }

/** A config imported on the about page (its import dialog), for the editor to install as it starts. */
export async function saveImportedConfig(config: ConfigCandidate): Promise<void> {
  await put('config', { config, at: Date.now() } satisfies SavedConfig);
}

/** The config imported on the about page, once. */
export async function takeImportedConfig(): Promise<ConfigCandidate | null> {
  const saved = await take<SavedConfig>('config');
  return saved && Date.now() - saved.at < MAX_AGE_MS ? saved.config : null;
}

async function put(key: string, value: unknown): Promise<void> {
  const db = await open();
  try {
    await run(db, 'readwrite', (s) => s.put(value, key));
  } finally {
    db.close();
  }
}

/** Read a value and remove it. */
async function take<T>(key: string): Promise<T | undefined> {
  if (!(await exists())) return undefined;
  const db = await open();
  try {
    let saved: T | undefined;
    await run(db, 'readwrite', (s) => {
      const req = s.get(key);
      req.onsuccess = () => { saved = req.result as T | undefined; s.delete(key); };
    });
    return saved;
  } finally {
    db.close();
  }
}

/** Don't create the database on every start just to find it empty. */
async function exists(): Promise<boolean> {
  try {
    const dbs = await indexedDB.databases?.();
    if (dbs) return dbs.some((d) => d.name === DROPPED_DB_NAME);
  } catch { /* not supported: open it */ }
  return true;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DROPPED_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close(); // :VimOnlineClearAll
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function run(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}
