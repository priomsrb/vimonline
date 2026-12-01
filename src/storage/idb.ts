// Tiny IndexedDB helpers. One database per profile (src/storage/profile.ts).

import { dbNameOf, profileId } from './profile';

const DB_VERSION = 1;

/** Object stores. */
export const FILES = 'files'; // Neovim's /home/user tree: { path, data?, mtime? } (no data = directory)
export const LINKS = 'links'; // Disk links: { mount, kind, name, handle }

const dbs = new Map<string, Promise<IDBDatabase>>();
/** Set once the storage has been cleared (here or in another tab): nothing may write it again. */
let clearedError: Error | null = null;

/** This profile's database, or another profile's (by id; '' is the user's own). */
export function openDb(profile = profileId): Promise<IDBDatabase> {
  if (clearedError) return Promise.reject(clearedError);
  const name = dbNameOf(profile);
  let p = dbs.get(name);
  if (!p) {
    p = openNamed(name);
    dbs.set(name, p);
  }
  return p;
}

function openNamed(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: 'path' });
      if (!db.objectStoreNames.contains(LINKS)) db.createObjectStore(LINKS, { keyPath: 'mount' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab is deleting the database (:VimAnywhereClearAll): let it, and stop writing, or
      // this tab's next save would bring back a half-empty copy.
      db.onversionchange = () => {
        db.close();
        dbs.clear();
        clearedError = new Error("VimAnywhere's storage was cleared in another tab. Reload the page.");
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB is blocked by another open tab of an older version'));
  });
}

export function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

export async function getAll<T>(store: string, profile = profileId): Promise<T[]> {
  const db = await openDb(profile);
  return promisify(db.transaction(store).objectStore(store).getAll() as IDBRequest<T[]>);
}

/** Key range covering everything strictly under a directory path. */
export function under(dir: string): IDBKeyRange {
  return IDBKeyRange.bound(dir + '/', dir + '/￿');
}

/**
 * Close every open database and refuse to open any again in this page. Deleting a database waits
 * until every connection to it is closed.
 */
export async function closeAllDbs(reason: string): Promise<void> {
  clearedError = new Error(reason);
  const open = [...dbs.values()];
  dbs.clear();
  for (const p of open) {
    try { (await p).close(); } catch { /* never opened */ }
  }
}
