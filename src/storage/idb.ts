// Tiny IndexedDB helpers. One database for the whole app.

const DB_NAME = 'vimanywhere';
const DB_VERSION = 1;

/** Object stores. */
export const FILES = 'files'; // Neovim's /home/user tree: { path, data?, mtime? } (no data = directory)
export const LINKS = 'links'; // Disk links: { mount, kind, name, handle }

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: 'path' });
      if (!db.objectStoreNames.contains(LINKS)) db.createObjectStore(LINKS, { keyPath: 'mount' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB is blocked by another open tab of an older version'));
  });
  return dbPromise;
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

export async function getAll<T>(store: string): Promise<T[]> {
  const db = await openDb();
  return promisify(db.transaction(store).objectStore(store).getAll() as IDBRequest<T[]>);
}

/** Key range covering everything strictly under a directory path. */
export function under(dir: string): IDBKeyRange {
  return IDBKeyRange.bound(dir + '/', dir + '/￿');
}
