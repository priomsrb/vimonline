// Downloading plugin repositories from GitHub straight from the user's browser: no git, no proxy.
//
// - GitHub's API says which commit a branch or tag points at (60 requests an hour without a
//   token, 5000 with one). The browser's HTTP cache revalidates repeat requests with ETags, and
//   GitHub doesn't count those.
// - The file list comes from jsDelivr (falling back to the API's tree listing), and the files
//   from raw.githubusercontent.com (falling back to jsDelivr). Neither is rate limited.
// - Once the API limit is used up, a full commit id still works (jsDelivr lists any commit), but
//   a branch or tag can only be listed by name, and jsDelivr's copy of a branch can be months
//   old (telescope.nvim's `master` was 18 months behind in Nov 2026). The commit id is then made
//   up from the file hashes (`CommitInfo.pseudo`), and every download is checked against the
//   listing's hash, so an out-of-date copy fails clearly instead of mixing old and new files.
// - With the refs Worker configured (worker/, VITE_GIT_REFS_URL), branches and tags keep resolving
//   to exact commits after the limit is used up; only commit messages and dates are missing. It
//   also passes on GitHub's .tar.gz of a commit, so a plugin is one download instead of hundreds
//   (`archive()`); if that fails, files are downloaded one by one as above.

import { canGunzip, gunzip, untar } from './tar';

export interface RepoId {
  owner: string;
  repo: string;
}

export interface CommitInfo {
  sha: string;
  /** ISO 8601. */
  date: string;
  subject: string;
  author: string;
  tree?: string;
  /** Not a real commit id: made up because GitHub's API wasn't available. */
  pseudo?: boolean;
  /** For pseudo commits: the branch or tag to download files from. */
  source?: string;
}

export interface RemoteFile {
  path: string;
  size: number;
  /** Content hash in whatever form the listing gave (only compared with itself). */
  hash: string;
}

/** An error shown to the user the way git would ("fatal: …"). */
export class GitError extends Error {}
export class NotFound extends GitError {}
class RateLimited extends Error {}

const TOKEN_KEY = 'vimonline.githubToken';
const DEFAULT_BRANCHES_KEY = 'vimonline.defaultBranches';

/** github.com URLs in their usual forms (https, ssh, git@). */
export function parseGitHubUrl(url: string): RepoId | null {
  const m = url.trim().match(
    /^(?:(?:https?|git|ssh):\/\/(?:[^@/]+@)?|git@)?(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  );
  return m ? { owner: m[1], repo: m[2] } : null;
}

function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* private mode */ }
}

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A file's hash the way jsDelivr's listing gives it (base64 SHA-256). */
export async function contentHash(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
  let bin = '';
  for (const b of digest) bin += String.fromCharCode(b);
  return `jsd:${btoa(bin)}`;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

/**
 * Vim Online's refs Worker (worker/), set at build time. Once GitHub's API limit is used up, it
 * says which commit a branch or tag points at, so downloads stay exact. Unset: not used.
 */
const REFS_URL = String(import.meta.env.VITE_GIT_REFS_URL ?? '').replace(/\/+$/, '') || null;
const REFS_TTL_MS = 60_000;
/** Archives bigger than this are downloaded file by file instead (which skips screenshots). */
const MAX_ARCHIVE_BYTES = 64 << 20;
/** Stop asking for archives after this many failures in a row (the Worker is down or over its limit). */
const MAX_ARCHIVE_FAILURES = 3;

/** The refs Worker's answer. */
interface Refs {
  head: string | null;
  branches: Record<string, string>;
  tags: Record<string, string>;
}

/** Limits how many downloads run at once (across all repositories). */
class Semaphore {
  private waiting: (() => void)[] = [];
  private running = 0;
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

/** The subject of a commit known only by its id (GitHub's rate limit was used up). */
export const NO_DETAILS_SUBJECT = "(no details: GitHub's rate limit is used up)";

export class GitHub {
  rateRemaining: number | null = null;
  private rateReset = 0;
  /** Called the first time the API limit stops a request (to tell the user once). */
  onRateLimited?: (resetAt: Date, hasToken: boolean) => void;
  private rateLimitReported = false;
  private readonly downloads = new Semaphore(16);
  private readonly archives = new Semaphore(6);
  private archiveFailures = 0;

  get token(): string | null {
    return storageGet(TOKEN_KEY);
  }
  set token(value: string | null) {
    storageSet(TOKEN_KEY, value || null);
    this.rateRemaining = null;
    this.rateReset = 0;
  }

  /** Answers from the refs Worker, per repository, for REFS_TTL_MS. */
  private readonly refsCache = new Map<string, { at: number; refs: Promise<Refs> }>();
  /** jsDelivr listings of exact commits, which never change. */
  private readonly commitListings = new Map<string, Promise<RemoteFile[]>>();

  /** Is the refs Worker configured (branches stay exact once the API limit is used up)? */
  get hasRefsLookup(): boolean {
    return !!REFS_URL;
  }

  /** Is there API budget to spare for optional extras (like tag lists)? */
  get canSpare(): boolean {
    return !!this.token || this.rateRemaining === null || this.rateRemaining > 30;
  }

  /** Can tags be listed without using up the API (the refs Worker lists them for free)? */
  get canListTags(): boolean {
    return this.hasRefsLookup || this.canSpare;
  }

  private async api<T>(path: string): Promise<T> {
    if (this.rateRemaining === 0 && Date.now() / 1000 < this.rateReset) throw new RateLimited();
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    const token = this.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await fetch(`https://api.github.com${path}`, { headers });
    } catch (e) {
      throw new GitError(`unable to access api.github.com: ${e instanceof Error ? e.message : String(e)}`);
    }
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining !== null) this.rateRemaining = Number(remaining);
    const reset = res.headers.get('x-ratelimit-reset');
    if (reset !== null) this.rateReset = Number(reset);
    if (res.ok) return (await res.json()) as T;
    if ((res.status === 403 || res.status === 429) && (this.rateRemaining === 0 || res.headers.has('retry-after'))) {
      if (!this.rateLimitReported) {
        this.rateLimitReported = true;
        this.onRateLimited?.(new Date(this.rateReset * 1000), !!token);
      }
      throw new RateLimited();
    }
    if (res.status === 401) {
      throw new GitError('GitHub rejected your token. Set a new one with :VimOnlineGitHubToken.');
    }
    if (res.status === 404 || res.status === 422) throw new NotFound(`not found on GitHub: ${path}`);
    throw new GitError(`GitHub API error ${res.status} for ${path}`);
  }

  async defaultBranch(r: RepoId): Promise<string> {
    const key = `${r.owner}/${r.repo}`.toLowerCase();
    let cache: Record<string, string> = {};
    try { cache = JSON.parse(storageGet(DEFAULT_BRANCHES_KEY) ?? '{}'); } catch { /* reset */ }
    if (cache[key]) return cache[key];
    let branch: string;
    try {
      branch = (await this.api<{ default_branch: string }>(`/repos/${r.owner}/${r.repo}`)).default_branch;
    } catch (e) {
      if (e instanceof NotFound) {
        throw new NotFound(`repository '${r.owner}/${r.repo}' not found on GitHub (or it's private)`);
      }
      if (!(e instanceof RateLimited)) throw e;
      const head = await this.viaRefs(r, (refs) => refs.head ?? undefined);
      if (!head) return this.guessDefaultBranch(r); // a guess: don't cache it
      branch = head;
    }
    cache[key] = branch;
    storageSet(DEFAULT_BRANCHES_KEY, JSON.stringify(cache));
    return branch;
  }

  private async guessDefaultBranch(r: RepoId): Promise<string> {
    for (const b of ['main', 'master']) {
      if (await this.jsdelivrList(r, b).then(() => true, () => false)) return b;
    }
    throw new GitError(
      `can't find the default branch of ${r.owner}/${r.repo}: GitHub's rate limit is used up ` +
        '(set a token with :VimOnlineGitHubToken)',
    );
  }

  /** The commit a branch, tag or (short) commit id points at. */
  async commit(r: RepoId, ref: string): Promise<CommitInfo> {
    try {
      const c = await this.api<{
        sha: string;
        commit: { message: string; author: { name: string }; committer: { date: string }; tree: { sha: string } };
      }>(`/repos/${r.owner}/${r.repo}/commits/${encodeURIComponent(ref)}`);
      return {
        sha: c.sha,
        date: c.commit.committer.date,
        subject: c.commit.message.split('\n')[0],
        author: c.commit.author.name,
        tree: c.commit.tree.sha,
      };
    } catch (e) {
      if (e instanceof NotFound) throw new NotFound(`'${ref}' not found in ${r.owner}/${r.repo}`);
      if (!(e instanceof RateLimited)) throw e;
      // A full commit id (from a lock file) is exact: jsDelivr can list it without the API.
      if (FULL_SHA.test(ref)) return this.bareCommit(r, ref.toLowerCase());
      if (/^[0-9a-f]{7,39}$/i.test(ref)) {
        throw new GitError(
          `can't look up commit ${ref}: GitHub's rate limit is used up (set a token with :VimOnlineGitHubToken)`,
        );
      }
      // The refs Worker knows the exact commit of a branch or tag.
      const refs = await this.viaRefs(r, (refs) => refs);
      if (refs) {
        const name = ref === 'HEAD' ? refs.head ?? ref : ref.replace(/^refs\/(heads|tags)\//, '');
        const sha = refs.branches[name] ?? refs.tags[name];
        if (!sha) throw new NotFound(`'${ref}' not found in ${r.owner}/${r.repo}`);
        return this.bareCommit(r, sha, false);
      }
      // Fall back to jsDelivr, which can serve a branch or tag without the API.
      const files = await this.jsdelivrList(r, ref);
      const sha = await sha1Hex(`jsdelivr:${r.owner}/${r.repo}@${ref}\n${files.map((f) => f.hash).join('\n')}`);
      return { sha, date: new Date().toISOString(), subject: `${ref} (from jsDelivr)`, author: '', pseudo: true, source: ref };
    }
  }

  /**
   * A commit known only by its full id (no message or date): it can still be listed exactly.
   * `verify`: check that it exists (not needed for ids the refs Worker just gave us).
   */
  private async bareCommit(r: RepoId, sha: string, verify = true): Promise<CommitInfo> {
    if (verify) await this.jsdelivrList(r, sha).catch(() => {
      throw new GitError(
        `can't look up commit ${sha} in ${r.owner}/${r.repo}: GitHub's rate limit is used up ` +
          "and jsDelivr doesn't have it (set a token with :VimOnlineGitHubToken)",
      );
    });
    return { sha, date: new Date().toISOString(), subject: NO_DETAILS_SUBJECT, author: '' };
  }

  /** Tags and the commits they point at (all of them from the refs Worker, else the API's first 100). */
  async tags(r: RepoId): Promise<Record<string, string>> {
    // The Worker costs no API budget and peels annotated tags: ask it first.
    const fromRefs = await this.viaRefs(r, (refs) => refs.tags);
    if (fromRefs) return fromRefs;
    const list = await this.api<{ name: string; commit: { sha: string } }[]>(
      `/repos/${r.owner}/${r.repo}/tags?per_page=100`,
    );
    return Object.fromEntries(list.map((t) => [t.name, t.commit.sha]));
  }

  /** Branch names and their commits (first 100). */
  async branches(r: RepoId): Promise<Record<string, string>> {
    try {
      const list = await this.api<{ name: string; commit: { sha: string } }[]>(
        `/repos/${r.owner}/${r.repo}/branches?per_page=100`,
      );
      return Object.fromEntries(list.map((b) => [b.name, b.commit.sha]));
    } catch (e) {
      const branches = e instanceof RateLimited ? await this.viaRefs(r, (refs) => refs.branches) : undefined;
      if (branches) return branches;
      throw e;
    }
  }

  /**
   * Ask the refs Worker (worker/, `VITE_GIT_REFS_URL`) and pick something from its answer.
   * Undefined if there's no Worker or it can't be reached; a repository it can't find is NotFound.
   */
  private async viaRefs<T>(r: RepoId, pick: (refs: Refs) => T | undefined): Promise<T | undefined> {
    if (!REFS_URL) return undefined;
    const key = `${r.owner}/${r.repo}`.toLowerCase();
    let entry = this.refsCache.get(key);
    if (!entry || Date.now() - entry.at > REFS_TTL_MS) {
      entry = { at: Date.now(), refs: this.fetchRefs(r) };
      this.refsCache.set(key, entry);
    }
    try {
      return pick(await entry.refs);
    } catch (e) {
      this.refsCache.delete(key);
      if (e instanceof NotFound) throw e;
      console.warn(`[vimonline] refs lookup for ${key} failed:`, e);
      return undefined;
    }
  }

  private async fetchRefs(r: RepoId): Promise<Refs> {
    const res = await fetch(`${REFS_URL}/v1/github/${r.owner}/${r.repo}`);
    // Only the refs Worker's own 404 (JSON) means "no such repository": a host that doesn't serve it at all
    // answers 404 too, and that's a Worker that can't be reached.
    if (res.status === 404 && (res.headers.get('content-type') ?? '').includes('application/json')) throw new NotFound(`repository '${r.owner}/${r.repo}' not found on GitHub (or it's private)`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Refs;
  }

  /**
   * Every file of a commit in one download: GitHub's .tar.gz, through the refs Worker. Null when
   * there's no Worker or it fails (the caller then downloads files one by one).
   */
  async archive(r: RepoId, sha: string): Promise<Map<string, Uint8Array> | null> {
    if (!REFS_URL || !canGunzip || !FULL_SHA.test(sha) || this.archiveFailures >= MAX_ARCHIVE_FAILURES) return null;
    sha = sha.toLowerCase();
    try {
      const files = await this.archives.run(async () => {
        const res = await fetch(`${REFS_URL}/v1/github/${r.owner}/${r.repo}/tar/${sha}`);
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        if (Number(res.headers.get('content-length') ?? 0) > MAX_ARCHIVE_BYTES) {
          await res.body.cancel();
          return null;
        }
        const tar = untar(await gunzip(res.body));
        if (tar.comment !== sha) throw new Error(`the archive is of ${tar.comment ?? 'an unknown commit'}, not ${sha}`);
        return tar.files;
      });
      this.archiveFailures = 0;
      return files;
    } catch (e) {
      this.archiveFailures++;
      console.warn(`[vimonline] archive of ${r.owner}/${r.repo}@${sha} failed, downloading files one by one:`, e);
      return null;
    }
  }

  /** Every file in the repository at `ref` (a commit id, or a branch for pseudo commits). */
  async listFiles(r: RepoId, ref: string, tree?: string): Promise<RemoteFile[]> {
    try {
      return await this.jsdelivrList(r, ref);
    } catch (e) {
      if (!tree) throw e;
    }
    const t = await this.api<{ tree: { path: string; type: string; size?: number; sha: string }[]; truncated: boolean }>(
      `/repos/${r.owner}/${r.repo}/git/trees/${tree}?recursive=1`,
    );
    return t.tree
      .filter((e) => e.type === 'blob')
      .map((e) => ({ path: e.path, size: e.size ?? 0, hash: `git:${e.sha}` }));
  }

  private jsdelivrList(r: RepoId, ref: string): Promise<RemoteFile[]> {
    if (!FULL_SHA.test(ref)) return this.fetchJsdelivrList(r, ref);
    const key = `${r.owner}/${r.repo}@${ref}`.toLowerCase();
    let listing = this.commitListings.get(key);
    if (!listing) {
      listing = this.fetchJsdelivrList(r, ref);
      listing.catch(() => this.commitListings.delete(key));
      this.commitListings.set(key, listing);
    }
    return listing;
  }

  private async fetchJsdelivrList(r: RepoId, ref: string): Promise<RemoteFile[]> {
    const url = `https://data.jsdelivr.com/v1/packages/gh/${r.owner}/${r.repo}@${encodeURIComponent(ref)}?structure=flat`;
    const res = await fetch(url).catch(() => null);
    if (!res?.ok) throw new GitError(`jsDelivr can't list ${r.owner}/${r.repo}@${ref} (${res?.status ?? 'offline'})`);
    const body = (await res.json()) as { files: { name: string; hash: string; size: number }[] };
    return body.files.map((f) => ({ path: f.name.replace(/^\//, ''), size: f.size, hash: `jsd:${f.hash}` }));
  }

  /**
   * One file's contents at `ref`. `expected`: its hash in the listing, to check it against. For a
   * branch or tag listed by jsDelivr, a missing or different file means jsDelivr's copy is out of
   * date (the files come from GitHub, which has the latest commit).
   */
  async file(r: RepoId, ref: string, path: string, expected?: string): Promise<Uint8Array> {
    let data: Uint8Array;
    try {
      data = await this.download(r, ref, path);
    } catch (e) {
      if (e instanceof NotFound && expected && !FULL_SHA.test(ref)) throw this.outOfDate(r, ref);
      throw e;
    }
    if (expected?.startsWith('jsd:') && (await contentHash(data)) !== expected) {
      if (!FULL_SHA.test(ref)) throw this.outOfDate(r, ref);
      throw new GitError(`${path} from ${r.owner}/${r.repo} doesn't match its listing (try again)`);
    }
    return data;
  }

  private outOfDate(r: RepoId, ref: string): GitError {
    const until = this.rateResetAt;
    const when = until ? ` until ${until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
    return new GitError(
      `jsDelivr's copy of ${r.owner}/${r.repo} '${ref}' is out of date, and GitHub's rate limit is used up${when} ` +
        '(set a token with :VimOnlineGitHubToken, or try again later)',
    );
  }

  /** When the API limit resets, if it's used up. */
  get rateResetAt(): Date | null {
    return this.rateRemaining === 0 && this.rateReset > Date.now() / 1000 ? new Date(this.rateReset * 1000) : null;
  }

  private download(r: RepoId, ref: string, path: string): Promise<Uint8Array> {
    return this.downloads.run(async () => {
      const urls = [
        `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${encodeURIComponent(ref)}/${encodePath(path)}`,
        `https://cdn.jsdelivr.net/gh/${r.owner}/${r.repo}@${encodeURIComponent(ref)}/${encodePath(path)}`,
      ];
      let last = '';
      let missing = 0;
      for (const url of urls) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await fetch(url).catch((e: unknown) => {
            last = e instanceof Error ? e.message : String(e);
            return null;
          });
          if (res?.ok) return new Uint8Array(await res.arrayBuffer());
          if (res) {
            last = `HTTP ${res.status}`;
            if (res.status === 404) { missing++; break; }
          }
        }
      }
      const msg = `can't download ${path} from ${r.owner}/${r.repo} (${last})`;
      throw missing === urls.length ? new NotFound(msg) : new GitError(msg);
    });
  }
}
