// :VimOnlineClearAll: delete everything Vim Online keeps in this browser, for every profile.
// ~ (config, plugins, files), sessions and unsaved changes, disk links, trial configs from GitHub,
// and small preferences (zoom, GitHub token, hints seen). Not touched: files on the user's disk, and
// the service worker's offline copy of the app and Neovim (no user data in it).
//
// The page must reload right after: the running Neovim still holds every file in memory, and any
// save would write them back.

import { closeAllDbs } from './idb';
import { dbNameOf, profileId } from './profile';
import { DROPPED_DB_NAME } from './dropped-files';

/** Every localStorage and sessionStorage key the app uses starts with this. */
const KEY_PREFIX = 'vimonline.';

export interface ClearResult {
  /** Another tab or window still has a database open: it's deleted once that one closes. */
  blocked: boolean;
}

export async function clearAllStorage(): Promise<ClearResult> {
  await closeAllDbs('Vim Online\'s storage has been cleared. Reload the page.');
  let blocked = false;
  await Promise.all((await databaseNames()).map((name) => new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => { console.error('could not delete', name, req.error); resolve(); };
    // The deletion stays queued and finishes when the other connection closes; don't wait for it.
    req.onblocked = () => { blocked = true; resolve(); };
  })));
  for (const store of [localStorageOrNull(), sessionStorageOrNull()]) {
    if (!store) continue;
    try {
      for (const key of Object.keys(store)) {
        if (key.startsWith(KEY_PREFIX)) store.removeItem(key);
      }
    } catch { /* storage blocked */ }
  }
  return { blocked };
}

/** The app's databases: the user's own, one per trial profile, and files dropped on the about page. */
async function databaseNames(): Promise<string[]> {
  const own = dbNameOf('');
  const known = new Set([own, dbNameOf(profileId), DROPPED_DB_NAME]);
  try {
    // Not in older Firefox/Safari; then only the ones this page knows about.
    for (const db of await indexedDB.databases?.() ?? []) {
      if (db.name && (db.name === own || db.name.startsWith(`${own}@`))) known.add(db.name);
    }
  } catch { /* ignore */ }
  return [...known];
}

function localStorageOrNull(): Storage | null {
  try { return localStorage; } catch { return null; }
}
function sessionStorageOrNull(): Storage | null {
  try { return sessionStorage; } catch { return null; }
}
