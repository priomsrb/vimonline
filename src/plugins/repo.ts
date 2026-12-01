// Plugin repositories as they sit in Neovim's filesystem: the files of one commit plus a small
// `.git` directory that looks like a real one (HEAD, refs, packed-refs, config), because plugin
// managers such as lazy.nvim read those files directly. What we know about the repository (its
// URL, branches, tags, the commits we've seen) is kept in `.git/vimanywhere.json`.
//
// There is no history: a checkout downloads the files of exactly one commit.

import type { NvimClient } from '../nvim/client';
import { writeIntoNvim } from '../files/inject';
import { contentHash, GitError, type CommitInfo, type GitHub, type RemoteFile, type RepoId } from './github';

export interface RepoMeta {
  v: 1;
  url: string;
  owner: string;
  repo: string;
  /** The checked-out local branch, or null for a detached HEAD. */
  branch: string | null;
  defaultBranch: string;
  /** The checked-out commit. */
  head: string;
  /** The commit before the last checkout (HEAD@{1}). */
  previousHead?: string;
  /** Remote branches (origin/<name>) and their commits. */
  remote: Record<string, string>;
  fetchHead?: string;
  /** Extra branches to fetch (`git remote set-branches --add`). */
  track?: string[];
  tags: Record<string, string>;
  commits: Record<string, CommitInfo>;
  /** Checked-out files and their content hashes (to update only what changed). */
  files: Record<string, string>;
}

/** Files that aren't worth downloading into a plugin (screenshots, CI config). */
const SKIP = /^\.github\/|\.(png|jpe?g|gif|webp|mp4|webm|mov|psd|ico)$/i;
const MAX_FILE_BYTES = 10 << 20;

const FS_LUA = `
local op, a, b = ...
local uv = vim.uv
if op == 'read' then
  local f = io.open(a, 'rb')
  if not f then return vim.NIL end
  local s = f:read('*a')
  f:close()
  return s
elseif op == 'kind' then
  local st = uv.fs_stat(a)
  if not st then return vim.NIL end
  if st.type == 'directory' then return #vim.fn.readdir(a) > 0 and 'dir' or 'empty' end
  return st.type
elseif op == 'rmrf' then
  vim.fn.delete(a, 'rf')
  return true
elseif op == 'remove' then
  local dirs = {}
  for _, rel in ipairs(b) do
    os.remove(a .. '/' .. rel)
    local d = vim.fs.dirname(rel)
    while d and d ~= '.' and d ~= '' do dirs[d] = true; d = vim.fs.dirname(d) end
  end
  local list = vim.tbl_keys(dirs)
  table.sort(list, function(x, y) return #x > #y end)
  for _, d in ipairs(list) do uv.fs_rmdir(a .. '/' .. d) end
  return true
elseif op == 'root' then
  local git = vim.fs.find('.git', { upward = true, path = a, type = 'directory', limit = 1 })[1]
  return git and vim.fs.dirname(git) or vim.NIL
end
`;

export interface RepoProgress {
  (text: string): void;
}

export class Repos {
  constructor(
    private readonly nvim: NvimClient,
    readonly gh: GitHub,
  ) {}

  private fs<T>(op: string, a: string, b?: unknown): Promise<T> {
    return this.nvim.lua<T>(FS_LUA, b === undefined ? [op, a] : [op, a, b]);
  }

  /** 'dir' (not empty), 'empty', 'file', or null if nothing is there. */
  kind(path: string): Promise<string | null> {
    return this.fs<string | null>('kind', path);
  }

  remove(path: string): Promise<void> {
    return this.fs('rmrf', path);
  }

  /** The repository containing `path`, if any. */
  root(path: string): Promise<string | null> {
    return this.fs<string | null>('root', path);
  }

  async readMeta(dir: string): Promise<RepoMeta | null> {
    const text = await this.fs<string | null>('read', `${dir}/.git/vimanywhere.json`);
    if (!text) return null;
    try {
      return JSON.parse(text) as RepoMeta;
    } catch {
      return null;
    }
  }

  /** Download a repository into `dir`, like `git clone`. */
  async clone(
    id: RepoId,
    url: string,
    dir: string,
    opts: {
      branch?: string;
      tag?: string;
      /** Like `--single-branch`: don't also track the default branch. */
      singleBranch?: boolean;
      checkout?: boolean;
      tags?: boolean;
      /** A full commit id to check out if the branch can't be looked up (see above). */
      commit?: string;
      progress?: RepoProgress;
    } = {},
  ): Promise<RepoMeta> {
    const defaultBranch = await this.gh.defaultBranch(id);
    // `clone -b` takes a branch or a tag: version-like names are taken to be tags.
    const isTag = !!opts.tag || (!!opts.branch && /^v?\d+(\.\d+)*([-+.].*)?$/.test(opts.branch));
    const ref = opts.tag ?? opts.branch ?? defaultBranch;
    const tip = await this.gh.commit(id, ref);
    // Without GitHub's API the branch comes from jsDelivr's copy, which can be months old. When the
    // caller knows the commit it will check out next (lazy.nvim's lock file), clone that instead:
    // it can be listed exactly.
    const commit = tip.pseudo && opts.commit ? await this.gh.commit(id, opts.commit).catch(() => tip) : tip;
    const meta: RepoMeta = {
      v: 1,
      url,
      owner: id.owner,
      repo: id.repo,
      branch: isTag ? null : ref,
      defaultBranch,
      head: commit.sha,
      remote: isTag ? {} : { [ref]: tip.sha },
      tags: isTag ? { [ref]: tip.sha } : {},
      commits: { [tip.sha]: tip, [commit.sha]: commit },
      files: {},
    };
    // A real clone fetches every branch. Plugin managers look for the default one (lazy.nvim reads
    // origin/HEAD and then refs/remotes/origin/<default>), so track it too.
    if (!opts.singleBranch && ref !== defaultBranch) {
      const main = await this.gh.commit(id, defaultBranch).catch(() => null);
      if (main) {
        meta.commits[main.sha] = main;
        meta.remote[defaultBranch] = main.sha;
      }
    }
    if (opts.tags !== false && !tip.pseudo && this.gh.canListTags) {
      meta.tags = { ...(await this.gh.tags(id).catch(() => ({}))), ...meta.tags };
    }
    if (opts.checkout !== false) await this.writeTree(dir, meta, commit, opts.progress);
    await this.writeGitDir(dir, meta);
    return meta;
  }

  /** Look up the latest commit of the tracked branches, like `git fetch`. */
  async fetch(dir: string, meta: RepoMeta, opts: { branches?: string[]; tags?: boolean } = {}): Promise<void> {
    const id = { owner: meta.owner, repo: meta.repo };
    const branches = new Set([...(opts.branches ?? []), ...(meta.track ?? []), ...Object.keys(meta.remote)]);
    if (meta.branch) branches.add(meta.branch);
    branches.add(meta.defaultBranch);
    for (const b of branches) {
      const c = await this.gh.commit(id, b);
      meta.commits[c.sha] = c;
      meta.remote[b] = c.sha;
    }
    meta.fetchHead = meta.remote[meta.branch ?? meta.defaultBranch];
    if (opts.tags && this.gh.canListTags) meta.tags = { ...meta.tags, ...(await this.gh.tags(id).catch(() => ({}))) };
    await this.writeGitDir(dir, meta);
  }

  /** Resolve a revision using only what we know locally (no network). */
  resolveLocal(meta: RepoMeta, rev: string): string | null {
    rev = rev.replace(/\^\{(commit)?\}$|\^0$|~0$/, '');
    const current = meta.branch ?? meta.defaultBranch;
    if (rev === 'HEAD' || rev === '@') return meta.head;
    if (rev === 'HEAD@{1}' || rev === '@{1}') return meta.previousHead ?? null;
    if (rev === 'FETCH_HEAD') return meta.fetchHead ?? meta.remote[current] ?? null;
    if (rev === '@{u}' || rev === '@{upstream}' || rev === 'HEAD@{u}') return meta.remote[current] ?? null;
    const named = rev.replace(/^refs\//, '');
    const m = named.match(/^(?:remotes\/)?origin\/(.+)$/);
    if (m) return m[1] === 'HEAD' ? meta.remote[meta.defaultBranch] ?? null : meta.remote[m[1]] ?? null;
    const heads = named.match(/^heads\/(.+)$/);
    if (heads) return heads[1] === meta.branch ? meta.head : null;
    const tag = named.match(/^tags\/(.+)$/);
    if (tag) return meta.tags[tag[1]] ?? null;
    if (rev === meta.branch) return meta.head;
    if (meta.tags[rev]) return meta.tags[rev];
    if (meta.remote[rev]) return meta.remote[rev];
    if (/^[0-9a-f]{4,40}$/i.test(rev)) {
      const lower = rev.toLowerCase();
      const all = [meta.head, ...Object.keys(meta.commits), ...Object.values(meta.remote), ...Object.values(meta.tags)];
      return all.find((sha) => sha.startsWith(lower)) ?? null;
    }
    return null;
  }

  /** Resolve a revision, asking GitHub if needed. */
  async resolve(meta: RepoMeta, rev: string): Promise<string> {
    const local = this.resolveLocal(meta, rev);
    if (local) return local;
    let remoteRef = rev.replace(/^refs\//, '').replace(/^(remotes\/)?origin\//, '').replace(/^(tags|heads)\//, '');
    if (/[@{}^~:]/.test(remoteRef) || !remoteRef) throw new GitError(`unknown revision '${rev}'`);
    // Tags are often written with or without a leading 'v'.
    const candidates = [remoteRef];
    if (/^v\d/.test(remoteRef)) candidates.push(remoteRef.slice(1));
    else if (/^\d/.test(remoteRef)) candidates.push(`v${remoteRef}`);
    let lastError: unknown;
    for (remoteRef of candidates) {
      try {
        const c = await this.gh.commit({ owner: meta.owner, repo: meta.repo }, remoteRef);
        meta.commits[c.sha] = c;
        if (/^(refs\/)?tags\//.test(rev) || /^v?\d+\./.test(remoteRef)) meta.tags[remoteRef] = c.sha;
        return c.sha;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof GitError ? lastError : new GitError(`unknown revision '${rev}'`);
  }

  /**
   * Check out a commit. `branch`: the local branch to be on afterwards (undefined keeps the
   * current one, null detaches HEAD).
   */
  async checkout(
    dir: string,
    meta: RepoMeta,
    sha: string,
    opts: { branch?: string | null; progress?: RepoProgress } = {},
  ): Promise<void> {
    const id = { owner: meta.owner, repo: meta.repo };
    let commit = meta.commits[sha];
    if (!commit) {
      commit = await this.gh.commit(id, sha);
      meta.commits[commit.sha] = commit;
    }
    if (opts.branch !== undefined) meta.branch = opts.branch;
    if (commit.sha !== meta.head || !Object.keys(meta.files).length) {
      await this.writeTree(dir, meta, commit, opts.progress);
      meta.previousHead = meta.head;
      meta.head = commit.sha;
    }
    await this.writeGitDir(dir, meta);
  }

  /**
   * Make the working tree match `commit`, writing only files that changed. The whole commit comes
   * as one archive when the refs Worker is there, and otherwise file by file.
   */
  private async writeTree(dir: string, meta: RepoMeta, commit: CommitInfo, progress?: RepoProgress): Promise<void> {
    const id = { owner: meta.owner, repo: meta.repo };
    const ref = commit.pseudo ? commit.source ?? meta.defaultBranch : commit.sha;
    const keep = (path: string, size: number) => !SKIP.test(path) && size <= MAX_FILE_BYTES && !path.startsWith('.git/');

    let listing: RemoteFile[];
    let get: (f: RemoteFile) => Promise<Uint8Array>;
    if (!commit.pseudo) progress?.('downloading');
    const archive = commit.pseudo ? null : await this.gh.archive(id, commit.sha);
    if (archive) {
      // Hashed like jsDelivr's listing, so a later file-by-file update still sees what's unchanged.
      listing = await Promise.all(
        [...archive]
          .filter(([path, data]) => keep(path, data.length))
          .map(async ([path, data]) => ({ path, size: data.length, hash: await contentHash(data) })),
      );
      get = async (f) => archive.get(f.path)!;
    } else {
      listing = (await this.gh.listFiles(id, ref, commit.tree)).filter((f) => keep(f.path, f.size));
      get = (f) => this.gh.file(id, ref, f.path, f.hash);
    }
    const wanted = new Map(listing.map((f) => [f.path, f.hash]));
    const changed = listing.filter((f) => meta.files[f.path] !== f.hash);
    const gone = Object.keys(meta.files).filter((p) => !wanted.has(p));

    let done = 0;
    const total = changed.length;
    if (!archive) progress?.(`0/${total} files`);
    const entries = await Promise.all(
      changed.map(async (f) => {
        const data = await get(f);
        if (!archive) progress?.(`${++done}/${total} files`);
        return { path: `${dir}/${f.path}`, data };
      }),
    );
    if (gone.length) await this.fs('remove', dir, gone);
    await writeIntoNvim(this.nvim, entries);
    meta.files = Object.fromEntries(wanted);
  }

  /** Write the .git files plugin managers read. */
  async writeGitDir(dir: string, meta: RepoMeta): Promise<void> {
    const git = `${dir}/.git`;
    const files: Record<string, string> = {
      HEAD: meta.branch ? `ref: refs/heads/${meta.branch}\n` : `${meta.head}\n`,
      config: [
        '[core]',
        '\trepositoryformatversion = 0',
        '\tbare = false',
        '[remote "origin"]',
        `\turl = ${meta.url}`,
        '\tfetch = +refs/heads/*:refs/remotes/origin/*',
        ...(meta.branch ? [`[branch "${meta.branch}"]`, '\tremote = origin', `\tmerge = refs/heads/${meta.branch}`] : []),
        '',
      ].join('\n'),
      'packed-refs': [
        '# pack-refs with: peeled fully-peeled sorted',
        ...Object.entries(meta.tags).sort().map(([t, sha]) => `${sha} refs/tags/${t}`),
        '',
      ].join('\n'),
      'refs/remotes/origin/HEAD': `ref: refs/remotes/origin/${meta.defaultBranch}\n`,
      'vimanywhere.json': JSON.stringify(meta),
      'vimanywhere.txt':
        'This is not a real git repository: VimAnywhere downloaded these files from GitHub and\n' +
        'keeps just enough here for plugin managers. There is no history.\n',
    };
    if (meta.branch) files[`refs/heads/${meta.branch}`] = `${meta.head}\n`;
    for (const [b, sha] of Object.entries(meta.remote)) files[`refs/remotes/origin/${b}`] = `${sha}\n`;
    if (meta.fetchHead) files.FETCH_HEAD = `${meta.fetchHead}\t\tbranch '${meta.branch ?? meta.defaultBranch}' of ${meta.url}\n`;
    if (meta.previousHead) files.ORIG_HEAD = `${meta.previousHead}\n`;
    await this.fs('rmrf', `${git}/refs`);
    const enc = new TextEncoder();
    await writeIntoNvim(
      this.nvim,
      [{ path: `${git}/objects` }, ...Object.entries(files).map(([rel, text]) => ({ path: `${git}/${rel}`, data: enc.encode(text) }))],
    );
  }
}
