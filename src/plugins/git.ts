// A stand-in for the `git` command, for plugin managers running inside Neovim. It understands
// the commands managers actually use (clone, fetch, checkout, pull, rev-parse, log, show-ref, …)
// on top of `Repos`, which downloads files from GitHub. There's no history, so `log` and
// `rev-list` only know the commits we've seen.

import { parseGitHubUrl } from './github';
import type { RepoMeta, RepoProgress, Repos } from './repo';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const HOME = '/home/user';

function resolvePath(cwd: string, p: string): string {
  if (p === '~' || p.startsWith('~/')) p = HOME + p.slice(1);
  const parts = (p.startsWith('/') ? p : `${cwd}/${p}`).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

function relativeTime(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  const units: [number, string][] = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [n, name] of units) {
    const v = Math.floor(s / n);
    if (v >= 1) return `${v} ${name}${v > 1 ? 's' : ''} ago`;
  }
  return `${Math.floor(s)} seconds ago`;
}

/**
 * Remove every `--name=value` / `--name value` / `-n value` option with one of these names.
 * Returns the last value (like git, the last one wins).
 */
function takeOption(args: string[], names: string[]): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length; ) {
    if (args[i] === '--') break;
    const n = names.find((n) => args[i] === n || (n.startsWith('--') && args[i].startsWith(`${n}=`)));
    if (!n) { i++; continue; }
    if (args[i] === n) value = args.splice(i, 2)[1];
    else value = args.splice(i, 1)[0].slice(n.length + 1);
  }
  return value;
}

function takeFlag(args: string[], ...names: string[]): boolean {
  let found = false;
  for (let i = args.length - 1; i >= 0; i--) {
    if (names.includes(args[i])) { args.splice(i, 1); found = true; }
  }
  return found;
}

/** Positional arguments (everything not starting with '-', up to '--'). */
function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a === '--') break;
    if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

const ok = (stdout = '', stderr = ''): GitResult => ({ code: 0, stdout, stderr });
const fail = (msg: string, code = 128): GitResult => ({ code, stdout: '', stderr: `fatal: ${msg}\n` });

export class Git {
  constructor(
    private readonly repos: Repos,
    private readonly progress?: (label: string) => RepoProgress & { done(): void },
  ) {}

  async run(argv: string[], cwd: string): Promise<GitResult> {
    const args = [...argv];
    try {
      // Global options.
      while (args.length && args[0].startsWith('-')) {
        const a = args.shift()!;
        if (a === '-C') cwd = resolvePath(cwd, args.shift() ?? '.');
        else if (a === '-c') args.shift();
        else if (a === '--version') return ok('git version 2.47.0 (VimAnywhere)\n');
        else if (a.startsWith('--git-dir=')) cwd = resolvePath(cwd, a.slice(10).replace(/\/\.git\/?$/, '') || '.');
        else if (a === '--git-dir') cwd = resolvePath(cwd, (args.shift() ?? '.').replace(/\/\.git\/?$/, '') || '.');
        // Options with a separate value (`--work-tree <dir>`, blink.cmp's version check): skip it too.
        else if (a === '--work-tree' || a === '--namespace') args.shift();
        // --no-pager, --literal-pathspecs, --work-tree=… and the like change nothing here.
      }
      const sub = args.shift();
      if (!sub) return ok('usage: git <command> [<args>]\n');
      if (sub === 'version') return ok('git version 2.47.0 (VimAnywhere)\n');
      if (sub === 'clone') return await this.clone(args, cwd);
      if (sub === 'ls-remote') return await this.lsRemote(args, cwd);
      if (sub === 'init') return fail("VimAnywhere can't create git repositories, only download them from GitHub", 1);

      const root = await this.repos.root(cwd);
      const meta = root ? await this.repos.readMeta(root) : null;
      if (!root || !meta) return fail('not a git repository (or any of the parent directories): .git');
      return await this.inRepo(sub, args, root, meta);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }

  private async inRepo(sub: string, args: string[], root: string, meta: RepoMeta): Promise<GitResult> {
    const r = this.repos;
    switch (sub) {
      case 'rev-parse': return this.revParse(args, root, meta);
      case 'log': return this.log(args, meta);
      case 'show': return this.log(['-1', ...args], meta);
      case 'rev-list': {
        const count = takeFlag(args, '--count');
        const revs = this.range(positionals(args), meta);
        const list = revs.from === revs.to || !revs.to ? [] : [revs.to];
        return ok(count ? `${list.length}\n` : list.map((s) => `${s}\n`).join(''));
      }
      case 'show-ref': return this.showRef(args, meta);
      case 'tag': return this.tag(args, meta);
      case 'describe': {
        const tag = Object.entries(meta.tags).find(([, sha]) => sha === meta.head)?.[0];
        return tag ? ok(`${tag}\n`) : fail('No names found, cannot describe anything.');
      }
      case 'branch': {
        if (takeFlag(args, '--show-current')) return ok(meta.branch ? `${meta.branch}\n` : '');
        if (takeFlag(args, '-r', '--remotes')) return ok(Object.keys(meta.remote).map((b) => `  origin/${b}\n`).join(''));
        return ok(meta.branch ? `* ${meta.branch}\n` : `* (HEAD detached at ${meta.head.slice(0, 7)})\n`);
      }
      case 'symbolic-ref': {
        const short = takeFlag(args, '--short', '-q', '--quiet');
        const ref = positionals(args)[0] ?? 'HEAD';
        if (ref === 'refs/remotes/origin/HEAD') {
          return ok(short ? `origin/${meta.defaultBranch}\n` : `refs/remotes/origin/${meta.defaultBranch}\n`);
        }
        if (!meta.branch) return fail('ref HEAD is not a symbolic ref');
        return ok(short ? `${meta.branch}\n` : `refs/heads/${meta.branch}\n`);
      }
      case 'remote': return this.remote(args, root, meta);
      case 'config': {
        const key = positionals(args.filter((a) => a !== '-f' && !a.endsWith('.git/config')))[0];
        if (key === 'remote.origin.url') return ok(`${meta.url}\n`);
        if (meta.branch && key === `branch.${meta.branch}.remote`) return ok('origin\n');
        if (meta.branch && key === `branch.${meta.branch}.merge`) return ok(`refs/heads/${meta.branch}\n`);
        return { code: 1, stdout: '', stderr: '' };
      }
      case 'fetch': {
        const tags = takeFlag(args, '--tags', '-t');
        const extra = positionals(args).filter((a) => a !== 'origin' && !a.includes(':') && !/^[0-9a-f]{7,40}$/.test(a));
        await r.fetch(root, meta, { branches: extra, tags });
        return ok();
      }
      case 'pull': {
        if (!meta.branch) return fail('You are not currently on a branch.');
        await r.fetch(root, meta);
        return this.fastForward(root, meta, meta.remote[meta.branch]);
      }
      case 'merge': {
        const target = positionals(args)[0] ?? '@{u}';
        return this.fastForward(root, meta, await r.resolve(meta, target));
      }
      case 'reset': {
        const rev = positionals(args)[0] ?? 'HEAD';
        const sha = await r.resolve(meta, rev);
        await this.withProgress(meta, (p) => r.checkout(root, meta, sha, { progress: p }));
        return ok(`HEAD is now at ${sha.slice(0, 7)} ${meta.commits[sha]?.subject ?? ''}\n`);
      }
      case 'checkout':
      case 'switch': return this.checkout(args, root, meta);
      case 'ls-files': {
        // Tracked files (what the checkout wrote). Nothing is ever modified or untracked here,
        // so --others/--modified/--deleted list nothing.
        if (args.some((a) => ['-o', '--others', '-m', '--modified', '-d', '--deleted'].includes(a))) {
          if (!args.some((a) => a === '-c' || a === '--cached')) return ok();
        }
        const nul = takeFlag(args, '-z');
        const prefixes = positionals(args).map((p) => p.replace(/^\.\/?/, '').replace(/\/$/, '')).filter(Boolean);
        const files = Object.keys(meta.files)
          .filter((f) => !prefixes.length || prefixes.some((p) => f === p || f.startsWith(`${p}/`)))
          .sort();
        return ok(files.map((f) => f + (nul ? '\0' : '\n')).join(''));
      }
      case 'status':
      case 'diff':
      case 'submodule':
      case 'clean':
      case 'gc':
      case 'prune':
      case 'stash':
      case 'maintenance':
      case 'update-ref':
      case 'worktree':
      case 'notes':
        // Nothing local ever changes and there are no submodules: report "nothing to do".
        return ok();
      default:
        return { code: 1, stdout: '', stderr: `VimAnywhere: \`git ${sub}\` isn't available in the browser.\n` };
    }
  }

  private withProgress<T>(meta: RepoMeta, fn: (p?: RepoProgress) => Promise<T>): Promise<T> {
    const p = this.progress?.(meta.repo);
    return fn(p).finally(() => p?.done());
  }

  private async clone(args: string[], cwd: string): Promise<GitResult> {
    const branch = takeOption(args, ['-b', '--branch']);
    // Added by plugins.lua: the commit lazy-lock.json pins this plugin to.
    const locked = takeOption(args, ['--vimanywhere-commit']);
    takeOption(args, ['--depth', '--filter', '--origin', '-o', '--jobs', '-j', '--reference', '--separate-git-dir', '-c', '--config']);
    const noCheckout = takeFlag(args, '-n', '--no-checkout');
    const singleBranch = takeFlag(args, '--single-branch');
    const [url, target] = positionals(args);
    if (!url) return fail('You must specify a repository to clone.');
    const id = parseGitHubUrl(url);
    if (!id) {
      return fail(`VimAnywhere can only download plugins from GitHub for now, not ${url}`);
    }
    const name = url.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop()!;
    const dir = resolvePath(cwd, target ?? name);
    const kind = await this.repos.kind(dir);
    if (kind && kind !== 'empty') {
      return fail(`destination path '${target ?? name}' already exists and is not an empty directory.`);
    }
    const p = this.progress?.(id.repo);
    try {
      await this.repos.clone(id, url, dir, { branch, singleBranch, checkout: !noCheckout, commit: locked, progress: p });
    } catch (e) {
      // Like git, don't leave a half-cloned directory behind.
      await this.repos.remove(dir).catch(() => {});
      throw e;
    } finally {
      p?.done();
    }
    return ok('', `Cloning into '${target ?? name}'...\n`);
  }

  private async lsRemote(args: string[], cwd: string): Promise<GitResult> {
    const tagsOnly = takeFlag(args, '--tags', '-t');
    const headsOnly = takeFlag(args, '--heads', '-h', '--branches', '-b');
    const symref = takeFlag(args, '--symref');
    // --refs leaves out the peeled `<tag>^{}` lines.
    const refsOnly = takeFlag(args, '--refs');
    const [where, ...patterns] = positionals(args);
    let url = where ?? 'origin';
    if (url === 'origin') {
      const root = await this.repos.root(cwd);
      const meta = root ? await this.repos.readMeta(root) : null;
      if (!meta) return fail("'origin' does not appear to be a git repository");
      url = meta.url;
    }
    const id = parseGitHubUrl(url);
    if (!id) return fail(`VimAnywhere can only reach GitHub for now, not ${url}`);
    const gh = this.repos.gh;
    const lines: string[] = [];
    if (!tagsOnly && !headsOnly) {
      const def = await gh.defaultBranch(id);
      const head = await gh.commit(id, def);
      if (symref) lines.push(`ref: refs/heads/${def}\tHEAD`);
      lines.push(`${head.sha}\tHEAD`);
    }
    if (!tagsOnly) for (const [b, sha] of Object.entries(await gh.branches(id))) lines.push(`${sha}\trefs/heads/${b}`);
    // Real git also lists `<tag>^{}`: the commit an annotated tag points at (Neovim's :checkhealth
    // finds the latest release that way). We only know the commit, so both lines carry it.
    if (!headsOnly) {
      for (const [t, sha] of Object.entries(await gh.tags(id))) {
        lines.push(`${sha}\trefs/tags/${t}`);
        if (!refsOnly) lines.push(`${sha}\trefs/tags/${t}^{}`);
      }
    }
    const matching = patterns.length
      ? lines.filter((l) => patterns.some((p) => [`/${p}`, `\t${p}`, `/${p}^{}`].some((end) => l.endsWith(end))))
      : lines;
    return ok(matching.map((l) => `${l}\n`).join(''));
  }

  private revParse(args: string[], root: string, meta: RepoMeta): GitResult {
    let short = 0;
    let abbrevRef = false;
    const out: string[] = [];
    for (const a of args) {
      if (a === '--short') short = 7;
      else if (a.startsWith('--short=')) short = Number(a.slice(8)) || 7;
      else if (a === '--abbrev-ref') abbrevRef = true;
      else if (a === '--show-toplevel') out.push(root);
      else if (a === '--git-dir' || a === '--absolute-git-dir') out.push(`${root}/.git`);
      else if (a === '--is-inside-work-tree') out.push('true');
      else if (a === '--is-shallow-repository') out.push('true');
      else if (a.startsWith('-')) continue; // --verify, --quiet, --symbolic-full-name …
      else if (abbrevRef) {
        if (a === 'HEAD') out.push(meta.branch ?? 'HEAD');
        else if (/@\{u(pstream)?\}$/.test(a)) out.push(`origin/${meta.branch ?? meta.defaultBranch}`);
        else out.push(a);
      } else {
        const sha = this.repos.resolveLocal(meta, a);
        if (!sha) return fail(`ambiguous argument '${a}': unknown revision or path not in the working tree.`);
        out.push(short ? sha.slice(0, short) : sha);
      }
    }
    return ok(out.map((l) => `${l}\n`).join(''));
  }

  /** `a..b`, `a...b` or a single revision. */
  private range(revs: string[], meta: RepoMeta): { from?: string | null; to?: string | null } {
    const spec = revs[0] ?? 'HEAD';
    const m = spec.match(/^(.*?)\.\.\.?(.*)$/);
    if (m) {
      return { from: this.repos.resolveLocal(meta, m[1] || 'HEAD'), to: this.repos.resolveLocal(meta, m[2] || 'HEAD') };
    }
    return { to: this.repos.resolveLocal(meta, spec) };
  }

  private log(args: string[], meta: RepoMeta): GitResult {
    const pretty = takeOption(args, ['--pretty', '--format']);
    const dateShort = (takeOption(args, ['--date']) ?? '') === 'short';
    const oneline = takeFlag(args, '--oneline');
    const n = takeOption(args, ['-n', '--max-count']);
    const revs = positionals(args).filter((a) => !/^-\d+$/.test(a));
    const { from, to } = this.range(revs, meta);
    if (!to || from === to) return ok();
    const c = meta.commits[to];
    if (!c || n === '0') return ok();
    let fmt = oneline ? '%h %s' : pretty ? pretty.replace(/^(t?format|oneline):?/, '') : '';
    if (pretty === 'oneline') fmt = '%H %s';
    if (!fmt) fmt = 'commit %H%nAuthor: %an%nDate:   %cd%n%n    %s';
    const date = (iso: string) => (dateShort ? iso.slice(0, 10) : new Date(iso).toString());
    const refs = [
      meta.head === c.sha ? (meta.branch ? `HEAD -> ${meta.branch}` : 'HEAD') : '',
      ...Object.entries(meta.remote).filter(([, s]) => s === c.sha).map(([b]) => `origin/${b}`),
      ...Object.entries(meta.tags).filter(([, s]) => s === c.sha).map(([t]) => `tag: ${t}`),
    ].filter(Boolean).join(', ');
    const line = fmt.replace(/%(H|h|s|cr|ar|ci|ai|cI|aI|cd|ad|an|ae|cn|ct|at|d|D|b|B|n|%)/g, (_, k: string) => {
      switch (k) {
        case 'H': return c.sha;
        case 'h': return c.sha.slice(0, 7);
        case 's': return c.subject;
        case 'B': return c.subject;
        case 'b': return '';
        case 'cr': case 'ar': return relativeTime(c.date);
        case 'ci': case 'ai': case 'cI': case 'aI': return c.date;
        case 'cd': case 'ad': return date(c.date);
        case 'an': case 'cn': return c.author;
        case 'ae': return '';
        case 'ct': case 'at': return String(Math.floor(Date.parse(c.date) / 1000));
        case 'd': return refs ? ` (${refs})` : '';
        case 'D': return refs;
        case 'n': return '\n';
        default: return '%';
      }
    });
    return ok(`${line}\n`);
  }

  private showRef(args: string[], meta: RepoMeta): GitResult {
    const tags = takeFlag(args, '--tags');
    const heads = takeFlag(args, '--heads', '--branches');
    const hashOnly = takeFlag(args, '-s', '--hash');
    const patterns = positionals(args);
    const refs: [string, string][] = [];
    if (!tags && meta.branch) refs.push([`refs/heads/${meta.branch}`, meta.head]);
    if (!tags && !heads) for (const [b, s] of Object.entries(meta.remote)) refs.push([`refs/remotes/origin/${b}`, s]);
    if (!heads) for (const [t, s] of Object.entries(meta.tags)) refs.push([`refs/tags/${t}`, s]);
    const matching = patterns.length
      ? refs.filter(([ref]) => patterns.some((p) => ref === p || ref.endsWith(`/${p}`)))
      : refs;
    if (!matching.length) return { code: 1, stdout: '', stderr: '' };
    return ok(matching.map(([ref, sha]) => (hashOnly ? `${sha}\n` : `${sha} ${ref}\n`)).join(''));
  }

  private tag(args: string[], meta: RepoMeta): GitResult {
    const sort = takeOption(args, ['--sort']) ?? (takeFlag(args, '-v:refname') ? 'v:refname' : undefined);
    const pointsAt = takeOption(args, ['--points-at', '--contains']);
    takeFlag(args, '-l', '--list');
    const pattern = positionals(args)[0];
    let names = Object.keys(meta.tags);
    if (pointsAt) {
      const sha = this.repos.resolveLocal(meta, pointsAt);
      names = names.filter((t) => meta.tags[t] === sha);
    }
    if (pattern) {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      names = names.filter((t) => re.test(t));
    }
    if (sort?.includes('version')) {
      const key = (t: string) => t.replace(/^v/, '').split(/[.-]/).map((x) => Number(x) || 0);
      names.sort((a, b) => {
        const ka = key(a), kb = key(b);
        for (let i = 0; i < Math.max(ka.length, kb.length); i++) if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (ka[i] ?? 0) - (kb[i] ?? 0);
        return 0;
      });
      if (sort.startsWith('-')) names.reverse();
    } else {
      names.sort();
    }
    return ok(names.map((t) => `${t}\n`).join(''));
  }

  private async remote(args: string[], root: string, meta: RepoMeta): Promise<GitResult> {
    const sub = args.shift();
    if (!sub) return ok('origin\n');
    if (sub === '-v') return ok(`origin\t${meta.url} (fetch)\norigin\t${meta.url} (push)\n`);
    if (sub === 'get-url') return ok(`${meta.url}\n`);
    if (sub === 'set-branches') {
      takeFlag(args, '--add');
      const [, ...branches] = positionals(args);
      // Picked up by the next fetch.
      meta.track = [...new Set([...(meta.track ?? []), ...branches])];
      await this.repos.writeGitDir(root, meta);
      return ok();
    }
    if (sub === 'set-url') {
      const url = positionals(args)[1];
      const id = url ? parseGitHubUrl(url) : null;
      if (!id) return fail(`VimAnywhere can only reach GitHub for now, not ${url}`);
      Object.assign(meta, { url, owner: id.owner, repo: id.repo });
      await this.repos.writeGitDir(root, meta);
      return ok();
    }
    if (sub === 'show') return ok(`* remote origin\n  Fetch URL: ${meta.url}\n  HEAD branch: ${meta.defaultBranch}\n`);
    return ok();
  }

  private async fastForward(root: string, meta: RepoMeta, sha: string | undefined): Promise<GitResult> {
    if (!sha) return fail('no upstream commit to merge');
    if (sha === meta.head) return ok('Already up to date.\n');
    const from = meta.head;
    await this.withProgress(meta, (p) => this.repos.checkout(root, meta, sha, { progress: p }));
    return ok(`Updating ${from.slice(0, 7)}..${sha.slice(0, 7)}\nFast-forward\n`);
  }

  private async checkout(args: string[], root: string, meta: RepoMeta): Promise<GitResult> {
    const create = takeOption(args, ['-b', '-B', '-c', '-C', '--create', '--force-create']);
    const dashes = args.indexOf('--');
    const revs = positionals(args);
    if (dashes === 0 || (!revs.length && dashes >= 0)) return ok(); // `checkout -- <paths>`: nothing changed locally
    const rev = revs[0] ?? 'HEAD';
    const r = this.repos;
    if (create) {
      const sha = await r.resolve(meta, rev);
      await this.withProgress(meta, (p) => r.checkout(root, meta, sha, { branch: create, progress: p }));
      return ok('', `Switched to a new branch '${create}'\n`);
    }
    // A branch name (local or remote) switches to that branch; anything else detaches HEAD.
    const bare = rev.replace(/^refs\/heads\//, '');
    if (bare === meta.branch || (bare in meta.remote && !rev.startsWith('origin/'))) {
      const sha = bare === meta.branch ? meta.head : meta.remote[bare];
      await this.withProgress(meta, (p) => r.checkout(root, meta, sha, { branch: bare, progress: p }));
      return ok('', `Switched to branch '${bare}'\n`);
    }
    const sha = await r.resolve(meta, rev);
    await this.withProgress(meta, (p) => r.checkout(root, meta, sha, { branch: null, progress: p }));
    return ok('', `HEAD is now at ${sha.slice(0, 7)} ${meta.commits[sha]?.subject ?? ''}\n`);
  }
}
