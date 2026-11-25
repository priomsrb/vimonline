// Downloading plugin repositories from GitHub straight from the user's browser: no git, no proxy.
//
// - GitHub's API says which commit a branch or tag points at (60 requests an hour without a
//   token, 5000 with one). The browser's HTTP cache revalidates repeat requests with ETags, and
//   GitHub doesn't count those.
// - The file list comes from jsDelivr (falling back to the API's tree listing), and the files
//   from raw.githubusercontent.com (falling back to jsDelivr). Neither is rate limited.
// - Once the API limit is used up, jsDelivr alone serves branches (it can lag by up to 12 hours)
//   and the commit id is made up from the file hashes: see `CommitInfo.pseudo`.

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

const TOKEN_KEY = 'vimanywhere.githubToken';
const DEFAULT_BRANCHES_KEY = 'vimanywhere.defaultBranches';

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

export class GitHub {
  rateRemaining: number | null = null;
  private rateReset = 0;
  /** Called the first time the API limit stops a request (to tell the user once). */
  onRateLimited?: (resetAt: Date, hasToken: boolean) => void;
  private rateLimitReported = false;
  private readonly downloads = new Semaphore(16);

  get token(): string | null {
    return storageGet(TOKEN_KEY);
  }
  set token(value: string | null) {
    storageSet(TOKEN_KEY, value || null);
    this.rateRemaining = null;
    this.rateReset = 0;
  }

  /** Is there API budget to spare for optional extras (like tag lists)? */
  get canSpare(): boolean {
    return !!this.token || this.rateRemaining === null || this.rateRemaining > 30;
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
      throw new GitError('GitHub rejected your token. Set a new one with :VimAnywhereGitHubToken.');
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
      branch = await this.guessDefaultBranch(r);
      return branch; // a guess: don't cache it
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
        '(set a token with :VimAnywhereGitHubToken)',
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
      if (/^[0-9a-f]{7,40}$/i.test(ref)) {
        throw new GitError(
          `can't look up commit ${ref}: GitHub's rate limit is used up (set a token with :VimAnywhereGitHubToken)`,
        );
      }
      // Fall back to jsDelivr, which can serve a branch or tag without the API.
      const files = await this.jsdelivrList(r, ref);
      const sha = await sha1Hex(`jsdelivr:${r.owner}/${r.repo}@${ref}\n${files.map((f) => f.hash).join('\n')}`);
      return { sha, date: new Date().toISOString(), subject: `${ref} (from jsDelivr)`, author: '', pseudo: true, source: ref };
    }
  }

  /** Tags and the commits they point at (first 100). */
  async tags(r: RepoId): Promise<Record<string, string>> {
    const list = await this.api<{ name: string; commit: { sha: string } }[]>(
      `/repos/${r.owner}/${r.repo}/tags?per_page=100`,
    );
    return Object.fromEntries(list.map((t) => [t.name, t.commit.sha]));
  }

  /** Branch names and their commits (first 100). */
  async branches(r: RepoId): Promise<Record<string, string>> {
    const list = await this.api<{ name: string; commit: { sha: string } }[]>(
      `/repos/${r.owner}/${r.repo}/branches?per_page=100`,
    );
    return Object.fromEntries(list.map((b) => [b.name, b.commit.sha]));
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

  private async jsdelivrList(r: RepoId, ref: string): Promise<RemoteFile[]> {
    const url = `https://data.jsdelivr.com/v1/packages/gh/${r.owner}/${r.repo}@${encodeURIComponent(ref)}?structure=flat`;
    const res = await fetch(url).catch(() => null);
    if (!res?.ok) throw new GitError(`jsDelivr can't list ${r.owner}/${r.repo}@${ref} (${res?.status ?? 'offline'})`);
    const body = (await res.json()) as { files: { name: string; hash: string; size: number }[] };
    return body.files.map((f) => ({ path: f.name.replace(/^\//, ''), size: f.size, hash: `jsd:${f.hash}` }));
  }

  /** One file's contents at `ref`. */
  file(r: RepoId, ref: string, path: string): Promise<Uint8Array> {
    return this.downloads.run(async () => {
      const urls = [
        `https://raw.githubusercontent.com/${r.owner}/${r.repo}/${encodeURIComponent(ref)}/${encodePath(path)}`,
        `https://cdn.jsdelivr.net/gh/${r.owner}/${r.repo}@${encodeURIComponent(ref)}/${encodePath(path)}`,
      ];
      let last = '';
      for (const url of urls) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await fetch(url).catch((e: unknown) => {
            last = e instanceof Error ? e.message : String(e);
            return null;
          });
          if (res?.ok) return new Uint8Array(await res.arrayBuffer());
          if (res) {
            last = `HTTP ${res.status}`;
            if (res.status === 404) break;
          }
        }
      }
      throw new GitError(`can't download ${path} from ${r.owner}/${r.repo} (${last})`);
    });
  }
}
