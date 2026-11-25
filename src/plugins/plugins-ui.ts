// User-facing flows for plugins: the GitHub token, and installing what the config lists.

import type { Editor } from '../editor';
import { showDialog } from '../ui/dialog';
import type { Hint } from '../ui/hint';
import type { PluginService } from './plugins';

const INSTALL_AFTER_RESTART = 'vimanywhere.installPlugins';

const COMMANDS: Record<string, string> = { plug: 'PlugInstall', vundle: 'PluginInstall' };
const LABELS: Record<string, string> = { plug: 'vim-plug', vundle: 'Vundle' };

export async function askForToken(editor: Editor, plugins: PluginService): Promise<void> {
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = plugins.gh.token ? '(a token is set; leave empty to remove it)' : 'github_pat_… or ghp_…';
  input.className = 'dialog-input';
  input.setAttribute('aria-label', 'GitHub token');
  const link = document.createElement('p');
  link.append(
    'Create one at ',
    Object.assign(document.createElement('a'), {
      href: 'https://github.com/settings/personal-access-tokens/new',
      target: '_blank',
      rel: 'noopener',
      textContent: 'github.com/settings/personal-access-tokens',
    }),
    '. It needs no permissions: public repositories only.',
  );
  const choice = await showDialog<boolean>({
    title: 'GitHub token for plugin downloads',
    body: [
      'Without a token, GitHub allows 60 requests an hour, about 30 new plugins. A token raises that to 5000.',
      link,
      input,
      'The token is kept in this browser only and is sent only to api.github.com.',
    ],
    buttons: [
      { label: 'Cancel', value: false },
      { label: 'Save', value: true, primary: true },
    ],
    cancelValue: false,
    initialFocus: input,
  });
  if (choice) {
    const token = input.value.trim();
    plugins.gh.token = token || null;
    editor.message(token ? 'GitHub token saved.' : 'GitHub token removed.');
  }
  editor.focus();
}

/** Remember to install the config's plugins on the next start (right after applying a config). */
export function installPluginsAfterRestart(): void {
  try { sessionStorage.setItem(INSTALL_AFTER_RESTART, '1'); } catch { /* ignore */ }
}

function takeInstallFlag(): boolean {
  try {
    const set = sessionStorage.getItem(INSTALL_AFTER_RESTART) === '1';
    sessionStorage.removeItem(INSTALL_AFTER_RESTART);
    return set;
  } catch {
    return false;
  }
}

/**
 * vim-plug/Vundle configs list plugins that may not be installed yet. Right after a config is
 * applied, install them straight away; otherwise offer to. Then restart, so the config runs
 * again with its plugins (colorschemes and the like fail without them).
 */
export function watchMissingPlugins(
  editor: Editor,
  plugins: PluginService,
  hint: Hint,
  restart: () => Promise<void>,
): { pluginsMissing: () => boolean } {
  const auto = takeInstallFlag();
  const missing = new Map<string, string[]>();
  const started = new Set<string>();
  const ours = new Set<string>();
  let ready = false;

  const install = (manager: string) => {
    ours.add(manager);
    editor.nvim.request('nvim_command', [COMMANDS[manager]]).catch((e) => editor.message(String(e), true));
  };
  const act = () => {
    for (const [manager, names] of missing) {
      if (started.has(manager) || !COMMANDS[manager]) continue;
      if (auto) {
        install(manager);
        continue;
      }
      const n = names.length;
      hint.show(
        [`${n} plugin${n === 1 ? '' : 's'} in your config ${n === 1 ? "isn't" : "aren't"} installed yet (${LABELS[manager]}).`],
        [{ label: 'Install', run: () => install(manager) }],
        () => editor.focus(),
      );
    }
  };

  plugins.onMissing = (manager, names) => {
    missing.set(manager, names);
    if (ready) act();
  };
  plugins.onInstallStarted = (manager) => started.add(manager);
  plugins.onInstalled = (manager, results) => {
    missing.delete(manager);
    if (!ours.has(manager)) return;
    ours.delete(manager);
    if (results.some((r) => r.ok && r.from !== r.to)) {
      editor.message('Plugins installed. Restarting to load them…');
      setTimeout(() => void restart(), 1200);
    }
  };
  editor.nvim.on('vimanywhere_ready', () => {
    ready = true;
    // Configs often run :PlugInstall themselves on VimEnter; give them a moment first.
    setTimeout(act, 600);
  });
  return { pluginsMissing: () => missing.size > 0 };
}
