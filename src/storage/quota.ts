// Keeping the browser from deleting what's saved, and noticing when storage is running out.
//
// Without persistent storage, browsers may evict IndexedDB (and with it ~: config, plugins, files)
// when the disk runs low. Chrome and Safari grant or refuse `persist()` silently; Firefox asks the
// user, so it's only requested once there is something worth keeping (a visit after the first).

/** Storage is "almost full" past this share of the quota. */
const NEARLY_FULL = 0.9;

/** Ask the browser not to evict this site's storage. Resolves to whether it's persistent. */
export async function keepStorage(): Promise<boolean> {
  const storage = navigator.storage;
  if (!storage?.persist) return false;
  try {
    if (await storage.persisted()) return true;
    return await storage.persist();
  } catch {
    return false;
  }
}

export interface StorageUse {
  usage: number;
  quota: number;
}

/** How much of the quota is used, if it's nearly full (null when it isn't, or the browser can't say). */
export async function storageNearlyFull(): Promise<StorageUse | null> {
  try {
    const { usage, quota } = await navigator.storage.estimate();
    if (!usage || !quota) return null;
    return usage / quota >= NEARLY_FULL ? { usage, quota } : null;
  } catch {
    return null;
  }
}

/** Whether a failed write failed because storage is full. */
export function isQuotaError(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

export function formatBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / (1 << 20)))} MB`;
}
