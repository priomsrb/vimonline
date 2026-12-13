// User-facing flows around the config: importing and confirming a config, removing it, and noticing
// a config that breaks startup (so the user can get back in with safe mode).

import type { Editor } from '../editor';
import { preview, showDialog } from '../ui/dialog';
import { askForConfig } from './import-ui';
import {
  KIND_LABEL, applyConfig, detectPluginManagers, existingConfig, removeConfig, type ConfigCandidate,
} from './config';

/**
 * How long Neovim may take to finish loading the config before we suspect it's stuck, counted from
 * when Neovim is running: downloading Neovim itself (slow on a first visit) doesn't count.
 */
const STARTUP_TIMEOUT_MS = 15_000;

export async function askToApplyConfig(
  editor: Editor,
  c: ConfigCandidate,
  restart: () => Promise<void>,
): Promise<'apply' | 'cancel'> {
  const existing = await existingConfig(editor.nvim, c).catch(() => []);
  const managers = detectPluginManagers(c);
  const body: (string | Node)[] = [
    `This looks like ${KIND_LABEL[c.kind]}: ${c.name}` +
      (c.files.length > 1 ? ` (${c.files.length} files, starting with ${c.main.rel}).` : '.'),
    preview(new TextDecoder().decode(c.main.data)),
  ];
  if (managers.length) {
    body.push(`It uses ${managers.join(' and ')} to manage plugins.`);
  }
  if (existing.length) {
    body.push(`Your current config will be kept as a backup (${existing.map(tidy).join(', ')} → *.backup-<date>).`);
  }
  body.push(
    'Applying it restarts the editor' + (managers.length ? ' and installs its plugins from GitHub' : '') +
      '. Your open files and unsaved changes come back.',
  );

  const choice = await showDialog<'apply' | 'cancel'>({
    title: 'Use this as your Neovim config?',
    body,
    buttons: [
      { label: 'Cancel', value: 'cancel' },
      { label: 'Apply and restart', value: 'apply', primary: true },
    ],
    cancelValue: 'cancel',
  });
  if (choice === 'apply') {
    const backups = await applyConfig(editor.nvim, c);
    if (backups.length) console.info('config backups:', backups);
    await restart();
  } else {
    editor.focus();
  }
  return choice;
}

/** The import dialog, then the usual confirmation. */
export async function importConfig(editor: Editor, restart: () => Promise<void>): Promise<void> {
  const c = await askForConfig();
  if (!c) { editor.focus(); return; }
  await askToApplyConfig(editor, c, restart);
}

export async function confirmRemoveConfig(editor: Editor, restart: () => Promise<void>): Promise<void> {
  const choice = await showDialog<boolean>({
    title: 'Remove your config?',
    body: [
      'Your config (~/.config/nvim, ~/.vimrc and ~/.vim) is moved to *.backup-<date> folders, so you can ' +
        'bring it back later. The editor restarts with Neovim\'s defaults.',
    ],
    buttons: [
      { label: 'Cancel', value: false },
      { label: 'Remove and restart', value: true, primary: true },
    ],
    cancelValue: false,
  });
  if (!choice) { editor.focus(); return; }
  const backups = await removeConfig(editor.nvim);
  if (!backups.length) {
    editor.message('There is no config to remove.');
    editor.focus();
    return;
  }
  await restart();
}

export interface StartupWatchOptions {
  safeMode: boolean;
  /** Offer to restart in safe mode (with a reason). */
  offerSafeMode: (reason: string) => void;
  /** Is startup busy with something legitimate (downloading plugins)? Then it isn't stuck. */
  busy?: () => boolean;
  /** Are errors expected right now (plugins not installed yet)? Then don't suggest safe mode. */
  expectErrors?: () => boolean;
}

/**
 * Watch for a config that errors or hangs during startup. Neovim loads the config after the UI
 * attaches and announces VimEnter via 'vimonline_ready'. The clock starts once Neovim is running.
 */
export function watchStartup(editor: Editor, opts: StartupWatchOptions): void {
  if (opts.safeMode) return;
  let ready = false;
  editor.nvim.on('vimonline_startup_error', ([msg]) => {
    if (opts.expectErrors?.()) return;
    opts.offerSafeMode(
      `Your config reported errors while starting (the last one: ${String(msg)}). See :messages for all of them. ` +
        'Often these are harmless, such as Vim-only options.',
    );
  });
  editor.nvim.on('vimonline_ready', () => { ready = true; });

  const check = async () => {
    if (ready) return;
    // Waiting at a "Press ENTER" prompt isn't stuck. A config stuck in a loop doesn't answer at all.
    const mode = await Promise.race([
      editor.nvim.request<{ blocking: boolean }>('nvim_get_mode'),
      new Promise<null>((r) => setTimeout(() => r(null), 2000)),
    ]).catch(() => null);
    if (ready) return;
    if (mode?.blocking || opts.busy?.()) {
      setTimeout(check, STARTUP_TIMEOUT_MS);
      return;
    }
    opts.offerSafeMode(
      'Neovim hasn\'t finished starting after 15 seconds. Your config may be stuck (for example on a plugin ' +
        'that can\'t run in the browser).',
    );
  };
  void editor.running.then(() => setTimeout(check, STARTUP_TIMEOUT_MS));
}

function tidy(path: string): string {
  return path.replace('/home/user', '~');
}
