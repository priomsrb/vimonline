// Trying someone's config straight from GitHub: <host>/<owner>/<repo> (or /tree/<ref>/<path>).
//
// That URL runs in its own profile (src/storage/profile.ts), so the user's own config, files and
// session aren't touched. The first visit downloads the config into the profile's ~ before Neovim
// starts; later visits use that copy (fetch once). :VimAnywhereConfigUpdate pulls new commits, and
// :VimAnywhereConfigKeep installs it as the user's own config (with the usual backups).
//
// Repositories come in many shapes; see chooseConfig for what's recognised.

import type { NvimClient } from '../nvim/client';
import type { PreloadEntry } from '../nvim/shared';
import { writeIntoNvim } from '../files/inject';
import { GitError, NO_DETAILS_SUBJECT, type CommitInfo, type GitHub, type RepoId } from '../plugins/github';
import { FILES, getAll } from '../storage/idb';
import { repoLabel, type RepoSpec } from '../storage/profile';
import { configEntries, configKindOfFile, installPath, type ConfigCandidate, type ConfigKind } from './config';

/** What this profile's config is and where it came from (in the profile's ~, so it's saved with it). */
export const MARKER_PATH = '/home/user/.local/state/nvim/vimanywhere/repo-config.json';

export interface RepoConfigMarker {
  v: 1;
  spec: RepoSpec;
  commit: CommitInfo;
  kind: ConfigKind;
  name: string;
  /** The candidate's main file and all its files (paths as in ConfigCandidate). */
  main: string;
  rels: string[];
  /** The repository has submodules, which aren't downloaded. */
  submodules?: boolean;
}

/** A config found in a repository: which repository files go where (ConfigCandidate paths). */
export interface ConfigChoice {
  kind: ConfigKind;
  main: string;
  files: { remote: string; rel: string }[];
}

/** Not worth downloading into a config. */
const SKIP = /(^|\/)\.git\/|^\.github\/|\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|psd|ico|pdf|zip|gz|tgz)$/i;
const MAX_FILE_BYTES = 5 << 20;
/** Top-level folders that make a repository a ~/.vim (one meant to be cloned as ~/.vim). */
const VIM_RUNTIME_DIRS = new Set([
  'after', 'autoload', 'bundle', 'colors', 'compiler', 'doc', 'ftdetect', 'ftplugin', 'indent',
  'keymap', 'pack', 'plugin', 'spell', 'syntax',
]);

const lc = (s: string) => s.toLowerCase();

function inside(paths: string[], dir: string): string[] {
  return paths.filter((p) => p.startsWith(dir + '/')).map((p) => p.slice(dir.length + 1));
}

/**
 * Find the config in a repository's file list (paths relative to its root, or to the folder the
 * URL points at). In order:
 * - Neovim: init.lua/init.vim at the top (the repo is ~/.config/nvim), or an `nvim` folder up to
 *   two levels down holding one (dotfiles repos: `.config/nvim`, `nvim`, stow's `nvim/.config/nvim`).
 * - Vim: a `.vimrc`/`_vimrc`/`vimrc` at the top together with a `.vim`/`vimfiles`/`vim` folder
 *   (→ ~/.vimrc + ~/.vim); a `vimrc` next to autoload/, plugin/… (the repo is ~/.vim); a vimrc on
 *   its own; or a `.vim` folder with a vimrc inside.
 * - Otherwise the same, one folder down (stow layouts such as `vim/.vimrc` + `vim/.vim`).
 * Neovim wins when a repository has both.
 */
export function chooseConfig(paths: string[], depth = 0): ConfigChoice | null {
  const top = new Map(paths.filter((p) => !p.includes('/')).map((p) => [lc(p), p]));
  const dirs = new Map<string, string>();
  for (const p of paths) {
    const i = p.indexOf('/');
    if (i > 0) dirs.set(lc(p.slice(0, i)), p.slice(0, i));
  }
  const whole = (prefix: string) =>
    inside(paths, prefix).map((rel) => ({ remote: `${prefix}/${rel}`, rel }));

  const nvimMain = top.get('init.lua') ?? top.get('init.vim');
  if (nvimMain) return { kind: 'nvim-folder', main: nvimMain, files: paths.map((p) => ({ remote: p, rel: p })) };
  const nvimDir = paths
    .map((p) => p.match(/^((?:[^/]+\/){0,2}nvim)\/init\.(?:lua|vim)$/i)?.[1])
    .filter((d): d is string => !!d)
    .sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
  if (nvimDir) {
    const files = whole(nvimDir);
    const main = files.find((f) => lc(f.rel) === 'init.lua') ?? files.find((f) => lc(f.rel) === 'init.vim')!;
    return { kind: 'nvim-folder', main: main.rel, files };
  }

  const vimrc = top.get('.vimrc') ?? top.get('_vimrc') ?? top.get('vimrc');
  const vimDir = dirs.get('.vim') ?? dirs.get('vimfiles') ?? dirs.get('vim');
  if (vimrc && vimDir) {
    const files = [
      { remote: vimrc, rel: '.vimrc' },
      ...whole(vimDir).map((f) => ({ remote: f.remote, rel: `.vim/${f.rel}` })),
    ];
    return { kind: 'vim-home', main: '.vimrc', files };
  }
  if (vimrc && [...dirs.keys()].some((d) => VIM_RUNTIME_DIRS.has(d))) {
    return { kind: 'vim-folder', main: vimrc, files: paths.map((p) => ({ remote: p, rel: p })) };
  }
  if (vimrc) return { kind: 'vimrc', main: vimrc, files: [{ remote: vimrc, rel: vimrc }] };
  if (vimDir) {
    const files = whole(vimDir);
    const main = files.find((f) => /^_?vimrc$/i.test(f.rel));
    if (main) return { kind: 'vim-folder', main: main.rel, files };
  }

  if (depth === 0) {
    for (const d of [...dirs.values()].sort()) {
      const c = chooseConfig(inside(paths, d), 1);
      if (c) return { ...c, files: c.files.map((f) => ({ ...f, remote: `${d}/${f.remote}` })) };
    }
  }
  return null;
}

export interface FetchedConfig {
  candidate: ConfigCandidate;
  marker: RepoConfigMarker;
}

/** The commit the spec points at now. */
async function resolve(gh: GitHub, spec: RepoSpec): Promise<CommitInfo> {
  const id: RepoId = { owner: spec.owner, repo: spec.repo };
  return gh.commit(id, spec.ref ?? (await gh.defaultBranch(id)));
}

/** Download the config a repository holds. */
export async function fetchRepoConfig(
  gh: GitHub,
  spec: RepoSpec,
  progress: (text: string) => void,
  known?: CommitInfo,
): Promise<FetchedConfig> {
  const id: RepoId = { owner: spec.owner, repo: spec.repo };
  const label = repoLabel(spec);
  const commit = known ?? (await resolve(gh, spec));
  const ref = commit.pseudo ? commit.source! : commit.sha;
  const listing = await gh.listFiles(id, ref, commit.tree);
  const all = listing.map((f) => f.path);
  const hashes = new Map(listing.map((f) => [f.path, f.hash]));
  const big = new Set(listing.filter((f) => f.size > MAX_FILE_BYTES).map((f) => f.path));
  const usable = all.filter((p) => !SKIP.test(p) && !big.has(p));

  let choice: ConfigChoice | null;
  const sub = spec.path?.replace(/^\/+|\/+$/g, '');
  if (sub && usable.includes(sub)) {
    // A single file (a /blob/ URL).
    const name = sub.slice(sub.lastIndexOf('/') + 1);
    const kind = configKindOfFile(name) ?? 'vimrc';
    choice = { kind, main: name, files: [{ remote: sub, rel: name }] };
  } else if (sub) {
    const found = chooseConfig(inside(usable, sub));
    if (!inside(all, sub).length) throw new GitError(`'${sub}' not found in ${spec.owner}/${spec.repo}`);
    choice = found && { ...found, files: found.files.map((f) => ({ ...f, remote: `${sub}/${f.remote}` })) };
  } else {
    choice = chooseConfig(usable);
  }
  if (!choice) {
    throw new GitError(
      `no Vim or Neovim config found in github.com/${label} (looked for init.lua or init.vim, an nvim folder, ` +
        '.vimrc or vimrc, and a .vim folder)',
    );
  }

  let done = 0;
  const total = choice.files.length;
  progress(`Downloading the config from github.com/${label}… 0 of ${total} files`);
  const files = await Promise.all(choice.files.map(async (f) => {
    const data = await gh.file(id, ref, f.remote, hashes.get(f.remote));
    progress(`Downloading the config from github.com/${label}… ${++done} of ${total} files`);
    return { rel: f.rel, data };
  }));
  const main = files.find((f) => f.rel === choice.main)!;
  const candidate: ConfigCandidate = { kind: choice.kind, name: `github.com/${label}`, files, main };
  const marker: RepoConfigMarker = {
    v: 1,
    spec,
    commit,
    kind: choice.kind,
    name: candidate.name,
    main: choice.main,
    rels: files.map((f) => f.rel),
    submodules: all.includes('.gitmodules') || undefined,
  };
  return { candidate, marker };
}

function markerEntry(marker: RepoConfigMarker): PreloadEntry {
  return { path: MARKER_PATH, data: new TextEncoder().encode(JSON.stringify(marker, null, 2)) };
}

export function readMarker(entries: { path: string; data?: Uint8Array }[]): RepoConfigMarker | null {
  const e = entries.find((x) => x.path === MARKER_PATH);
  if (!e?.data) return null;
  try {
    const m = JSON.parse(new TextDecoder().decode(e.data)) as RepoConfigMarker;
    return m.v === 1 ? m : null;
  } catch {
    return null;
  }
}

/** The files to preload for a fetched config, the marker included. */
export function repoConfigEntries(f: FetchedConfig): PreloadEntry[] {
  return [...configEntries(f.candidate), markerEntry(f.marker)];
}

/** The paths a config installed, the init.vim shim included. */
function installedPaths(m: RepoConfigMarker): string[] {
  const paths = m.rels.map((rel) => installPath(m.kind, rel));
  if (m.kind === 'vimrc' || m.kind === 'vim-folder' || m.kind === 'vim-home') {
    paths.push('/home/user/.config/nvim/init.vim');
  }
  return paths;
}

const READ_MARKER_LUA = `
local f = io.open(..., 'rb')
if not f then return vim.NIL end
local s = f:read('*a')
f:close()
return s
`;

/** Remove files, then the folders they leave empty (up to ~). */
const REMOVE_LUA = `
local dirs = {}
for _, p in ipairs(...) do
  os.remove(p)
  local d = vim.fs.dirname(p)
  while d and #d > #'/home/user' do dirs[d] = true; d = vim.fs.dirname(d) end
end
local list = vim.tbl_keys(dirs)
table.sort(list, function(a, b) return #a > #b end)
for _, d in ipairs(list) do vim.uv.fs_rmdir(d) end
`;

export async function currentMarker(nvim: NvimClient): Promise<RepoConfigMarker | null> {
  const text = await nvim.lua<string | null>(READ_MARKER_LUA, [MARKER_PATH]);
  return text ? readMarker([{ path: MARKER_PATH, data: new TextEncoder().encode(text) }]) : null;
}

/**
 * :VimAnywhereConfigUpdate: download the config again if the repository has new commits.
 * Returns the new commit, or null when already up to date. Neovim must restart afterwards.
 */
export async function updateRepoConfig(
  nvim: NvimClient,
  gh: GitHub,
  spec: RepoSpec,
  progress: (text: string) => void,
): Promise<{ from: CommitInfo | null; to: CommitInfo } | null> {
  const old = await currentMarker(nvim);
  const commit = await resolve(gh, spec);
  if (old && old.commit.sha === commit.sha) return null;
  const fetched = await fetchRepoConfig(gh, spec, progress, commit);
  if (old) await nvim.lua(REMOVE_LUA, [installedPaths(old)]);
  await writeIntoNvim(nvim, repoConfigEntries(fetched));
  return { from: old?.commit ?? null, to: commit };
}

/**
 * :VimAnywhereConfigKeep, on the user's own profile: the config as it is in the trial profile
 * `profile` (with any edits made there), ready for askToApplyConfig.
 */
export async function configFromProfile(profile: string): Promise<ConfigCandidate | null> {
  const records = await getAll<{ path: string; data?: Uint8Array }>(FILES, profile);
  const marker = readMarker(records);
  if (!marker) return null;
  const byPath = new Map(records.map((r) => [r.path, r.data]));
  const files = marker.rels.flatMap((rel) => {
    const data = byPath.get(installPath(marker.kind, rel));
    return data ? [{ rel, data }] : [];
  });
  const main = files.find((f) => f.rel === marker.main);
  return main ? { kind: marker.kind, name: marker.name, files, main } : null;
}

export function shortCommit(c: CommitInfo): string {
  return c.pseudo ? (c.source ?? 'latest') : c.sha.slice(0, 7);
}

/** The short commit, with its subject when there is a real one ("803bc18: Fix …", or just "803bc18"). */
export function commitLabel(c: CommitInfo): string {
  const short = shortCommit(c);
  return c.pseudo || !c.subject || c.subject === NO_DETAILS_SUBJECT ? short : `${short}: ${c.subject}`;
}

const KEEP_KEY = 'vimanywhere.keepConfigFrom';

/** Ask the user's own profile (loaded next, in this tab) to offer installing this profile's config. */
export function requestKeep(profile: string): void {
  try { sessionStorage.setItem(KEEP_KEY, profile); } catch { /* storage blocked */ }
}

export function takeKeepRequest(): string | null {
  try {
    const v = sessionStorage.getItem(KEEP_KEY);
    sessionStorage.removeItem(KEEP_KEY);
    return v;
  } catch {
    return null;
  }
}
