// Small per-browser preferences (e.g. the font zoom). Synchronous and best-effort: storage can be
// missing or throw (private mode, blocked site data), and callers must work without it.

export function prefGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function prefSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode etc. */ }
}

export function prefRemove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* private mode etc. */ }
}
