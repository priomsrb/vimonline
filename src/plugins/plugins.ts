// The page's side of plugin management: runs `git` for Neovim (see src/nvim/plugins.lua) and
// installs plugins for VimAnywhere's built-in vim-plug and Vundle (src/nvim/plug.vim).

import type { NvimClient } from '../nvim/client';
import type { Progress } from '../ui/progress';
import { Git, type GitResult } from './git';
import { GitHub, parseGitHubUrl } from './github';
import { Repos } from './repo';

/** A plugin to install or update, from plug.vim. */
interface InstallSpec {
  name: string;
  url: string;
  dir: string;
  branch: string;
  tag: string;
  commit: string;
  update: boolean;
}

interface InstallResult {
  name: string;
  ok: boolean;
  message: string;
  /** Commit before ('' if newly installed) and after. */
  from: string;
  to: string;
}

const INSTALL_CONCURRENCY = 4;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export class PluginService {
  readonly gh = new GitHub();
  readonly repos: Repos;
  readonly git: Git;
  /** Plugins the user's config lists but that aren't installed (vim-plug/Vundle), by manager. */
  onMissing?: (manager: string, names: string[]) => void;
  /** An install for a manager finished. */
  onInstalled?: (manager: string, results: InstallResult[]) => void;
  /** An install for a manager started. */
  onInstallStarted?: (manager: string) => void;

  constructor(
    nvim: NvimClient,
    private readonly progress: Progress,
    message: (text: string, error?: boolean) => void,
  ) {
    this.repos = new Repos(nvim, this.gh);
    this.git = new Git(this.repos, (label) => progress.task(label));
    this.gh.onRateLimited = (resetAt, hasToken) => {
      const time = resetAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      // With the refs Worker, plugins keep installing exactly: only lazy.nvim's log loses commit
      // messages, which isn't worth interrupting anyone for.
      if (this.gh.hasRefsLookup) {
        console.info(`[vimanywhere] GitHub's API limit is used up until ${time}; the refs Worker takes over.`);
        return;
      }
      const used = hasToken
        ? `GitHub's rate limit for your token is used up until ${time}. `
        : `GitHub allows 60 requests an hour without a token, and they're used up until ${time}. `;
      const until = "Until then, plugins pinned to a commit still install, but jsDelivr's copy of a branch can be months old, so some may fail.";
      const token = hasToken ? '' : ' A token raises the limit: :VimAnywhereGitHubToken';
      message(used + until + token, true);
    };

    nvim.on('vimanywhere_git', ([id, args, cwd]) => {
      void this.runGit(args as string[], cwd as string).then((r) =>
        nvim.lua('VimAnywhere.proc.done(...)', [id, r]).catch((e) => console.error('git result lost', e)),
      );
    });
    nvim.handle('vimanywhere_git_sync', ([args, cwd]) => this.runGit(args as string[], cwd as string));
    nvim.on('vimanywhere_plugins_install', ([id, manager, specs]) => {
      this.onInstallStarted?.(manager as string);
      void this.install(specs as InstallSpec[]).then((results) => {
        this.onInstalled?.(manager as string, results);
        return nvim.lua('VimAnywhere.plugins.done(...)', [id, results]);
      }).catch((e) => console.error('plugin install failed', e));
    });
    nvim.on('vimanywhere_plugins_missing', ([manager, names]) => this.onMissing?.(manager as string, names as string[]));
  }

  /** Is a download running (or did one finish a moment ago)? */
  get busy(): boolean {
    return this.progress.busy;
  }

  private async runGit(args: string[], cwd: string): Promise<GitResult> {
    const r = await this.git.run(args, cwd);
    if (r.code !== 0) console.info('git', args.join(' '), '→', r.code, r.stderr.trim());
    return r;
  }

  async install(specs: InstallSpec[]): Promise<InstallResult[]> {
    return mapLimit(specs, INSTALL_CONCURRENCY, (s) => this.installOne(s));
  }

  private async installOne(s: InstallSpec): Promise<InstallResult> {
    const result = (ok: boolean, message: string, from = '', to = ''): InstallResult => ({ name: s.name, ok, message, from, to });
    const id = parseGitHubUrl(s.url);
    if (!id) return result(false, `only plugins on GitHub can be installed for now (${s.url})`);
    const progress = this.progress.task(s.name);
    try {
      let meta = await this.repos.readMeta(s.dir);
      const from = meta?.head ?? '';
      if (!meta) {
        if ((await this.repos.kind(s.dir)) === 'dir') {
          return result(false, `${s.dir} exists but wasn't installed by VimAnywhere. Remove it to reinstall.`);
        }
        meta = await this.repos.clone(id, s.url, s.dir, {
          branch: s.branch || undefined,
          tag: s.tag || undefined,
          progress,
        });
      } else if (s.update) {
        await this.repos.fetch(s.dir, meta, { branches: s.branch ? [s.branch] : [], tags: !!s.tag });
      }
      let target: string | undefined;
      let branch: string | null | undefined;
      if (s.commit) {
        target = await this.repos.resolve(meta, s.commit);
        branch = null;
      } else if (s.tag) {
        target = await this.repos.resolve(meta, `tags/${s.tag}`);
        branch = null;
      } else if (s.update) {
        const b = s.branch || meta.branch || meta.defaultBranch;
        target = meta.remote[b];
        branch = b;
      }
      if (target && (target !== meta.head || (branch !== undefined && branch !== meta.branch))) {
        await this.repos.checkout(s.dir, meta, target, { branch, progress });
      }
      return result(true, '', from, meta.head);
    } catch (e) {
      return result(false, errorText(e));
    } finally {
      progress.done();
    }
  }
}
