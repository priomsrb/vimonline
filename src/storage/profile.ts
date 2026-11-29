// Which profile this page runs: the user's own (the app's root URL), or a separate one for trying
// someone's config from GitHub (<host>/<owner>/<repo>, see src/config/repo-config.ts).
//
// A profile is a separate set of everything saved: its own IndexedDB database (~ and disk links)
// and its own per-profile localStorage keys (last screen, unsaved changes). So trying a config never
// touches the user's own config, files or session. Small preferences (zoom, GitHub token, hints
// seen) are shared.

/** The repository a profile's config comes from: <owner>/<repo>[/tree|blob/<ref>[/<path>]]. */
export interface RepoSpec {
  owner: string;
  repo: string;
  /** Branch, tag or commit; the default branch when missing. */
  ref?: string;
  /** Folder (or file) inside the repository holding the config. */
  path?: string;
}

const BASE_PATH = new URL(import.meta.env.BASE_URL, location.href).pathname;

/**
 * The profile id for a URL path: the path after the app's base, without slashes at either end or
 * `.git`, lowercased. Empty for the user's own profile. index.html computes the same thing (for
 * the last screen's key) before the app loads: keep them in sync.
 */
export function profileIdOf(pathname: string): string {
  const rel = pathname.startsWith(BASE_PATH) ? pathname.slice(BASE_PATH.length) : '';
  let id: string;
  try { id = decodeURIComponent(rel); } catch { id = rel; }
  id = id.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').toLowerCase();
  return id && parseRepoSpec(id) ? id : '';
}

/** `owner/repo`, `owner/repo/tree/<ref>/<path>` or `owner/repo/blob/<ref>/<file>`, as GitHub shows them. */
export function parseRepoSpec(path: string): RepoSpec | null {
  const parts = path.split('/').filter(Boolean);
  const name = /^[\w.-]+$/;
  if (parts.length < 2 || !name.test(parts[0]) || !name.test(parts[1])) return null;
  if (parts[0] === 'index.html' || parts[0].startsWith('.')) return null;
  const spec: RepoSpec = { owner: parts[0], repo: parts[1].replace(/\.git$/i, '') };
  if (parts.length === 2) return spec;
  // A ref with slashes (feature/x) can't be told apart from a path: the first segment is the ref.
  if ((parts[2] !== 'tree' && parts[2] !== 'blob') || parts.length < 4) return null;
  spec.ref = parts[3];
  if (parts.length > 4) spec.path = parts.slice(4).join('/');
  return spec;
}

/** This page's profile: '' for the user's own. */
export const profileId = profileIdOf(location.pathname);

/** The repository this page's profile tries, with the case the URL used. */
export const profileRepo: RepoSpec | null = profileId
  ? parseRepoSpec(decodeURIComponent(location.pathname.slice(BASE_PATH.length)).replace(/\.git\/?$/i, ''))
  : null;

export function dbNameOf(id: string): string {
  return id ? `vimanywhere@${id}` : 'vimanywhere';
}

/** A localStorage key for this profile's own data. */
export function profileKey(key: string): string {
  return profileId ? `${key}@${profileId}` : key;
}

/** The user's own profile (the app's root), keeping ?safe etc. out. */
export function mainProfileUrl(): string {
  return new URL(import.meta.env.BASE_URL, location.href).href;
}

export function repoLabel(r: RepoSpec): string {
  return `${r.owner}/${r.repo}` + (r.ref ? `@${r.ref}` : '') + (r.path ? `/${r.path}` : '');
}
