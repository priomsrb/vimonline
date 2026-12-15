import './style.css';
import { Editor } from './editor';
import { keyboardLockSupported } from './browser/shortcuts';
import { Hint, type HintLine } from './ui/hint';
import { showExitScreen } from './ui/exit-screen';
import { HomeStore } from './storage/home-store';
import { DiskLinks } from './storage/disk-links';
import { FsSync } from './storage/fs-sync';
import { LiveUnsaved } from './storage/live-unsaved';
import { ProfileLock } from './storage/profile-lock';
import { formatBytes, isQuotaError, keepStorage, storageNearlyFull } from './storage/quota';
import { loadLastScreen } from './storage/last-screen';
import { clearAllStorage } from './storage/clear-all';
import { takeDropped, takeImportedConfig } from './storage/dropped-files';
import { showDialog } from './ui/dialog';
import { askToApplyConfig, confirmRemoveConfig, importConfig, watchStartup } from './config/config-ui';
import { applyConfigBeforeStart } from './config/config';
import { FileManager, errorText, preloadDiskLinks } from './files/file-manager';
import type { PreloadEntry } from './nvim/shared';
import { Progress, type ProgressTask } from './ui/progress';
import { PluginService } from './plugins/plugins';
import { askForToken, installPluginsAfterRestart, watchMissingPlugins } from './plugins/plugins-ui';
import { GitHub } from './plugins/github';
import {
  configFromProfile, fetchRepoConfig, readMarker, repoConfigEntries, requestKeep, shortCommit, commitLabel, takeKeepRequest,
  updateRepoConfig, type RepoConfigMarker,
} from './config/repo-config';
import { mainProfileUrl, profileId, profileRepo, repoLabel } from './storage/profile';
import { EDITOR_STATE, editorNextAtRoot, rootUrl, setStartPage } from './about/start-page';
import { install, isolateWithServiceWorker, onAppUpdated, onLaunchFiles, registerServiceWorker } from './pwa/pwa';

const root = document.getElementById('editor')!;
const statusEl = document.getElementById('status')!;
const dropEl = document.getElementById('drop')!;
const KEYS_HINT_DISMISSED = 'vimonline.keysHintDismissed';
/** Corner indicator for background downloads (plugins, Neovim's runtime for offline use). */
const progress = new Progress(document.body);

type StatusAction = { label: string; run: () => void };

/** What the status box says when the download bar isn't showing. */
let lastStatus: [string | null, boolean, StatusAction | undefined] = ['Loading…', false, undefined];
/** Is the startup download bar showing? (see showDownload) */
let downloadBar = false;

function showStatus(text: string | null, isError = false, action?: StatusAction): void {
  lastStatus = [text, isError, action];
  if (downloadBar && !isError) return; // the bar stays until the download is done
  downloadBar = false;
  renderStatus(text, isError, action);
}

function renderStatus(text: string | null, isError = false, action?: StatusAction): void {
  statusEl.hidden = text === null;
  statusEl.textContent = text ?? '';
  statusEl.classList.toggle('error', isError);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = action.label;
    b.addEventListener('click', action.run);
    statusEl.append(' ', b);
  }
}

/** Only mention a runtime file being fetched on first read if it's slow (usually it takes ~20 ms). */
const LAZY_NOTE_DELAY_MS = 300;
/** Opening a file often fetches several in a row (ftplugin, indent, syntax): keep one note up meanwhile. */
const LAZY_NOTE_LINGER_MS = 400;
let lazyShowTimer = 0;
let lazyHideTimer = 0;
let lazyTask: ProgressTask | null = null;

/** Neovim is frozen while it waits for a runtime file: say why if it takes a while. */
function showLazyFetch(path: string, loading: boolean): void {
  const name = path.replace(/^\/runtime\//, '');
  clearTimeout(lazyShowTimer);
  clearTimeout(lazyHideTimer);
  if (!loading) {
    lazyHideTimer = window.setTimeout(() => {
      lazyTask?.done();
      lazyTask = null;
    }, LAZY_NOTE_LINGER_MS);
    return;
  }
  if (lazyTask) {
    lazyTask(name);
    return;
  }
  lazyShowTimer = window.setTimeout(() => {
    lazyTask = progress.task('Neovim runtime', { background: true });
    lazyTask(name);
  }, LAZY_NOTE_DELAY_MS);
}

/** Don't show the bar when the download is quick (e.g. from the offline cache). */
const DOWNLOAD_BAR_DELAY_MS = 300;
let downloadStarted = 0;
let downloadLatest = { loaded: 0, total: 0 };

const mb = (n: number) => (n / 1e6).toFixed(1);

/** Progress of Neovim's startup download: a bar in the status box if it takes a while. */
function showDownload(loaded: number, total: number): void {
  downloadLatest = { loaded, total };
  if (!total) return;
  if (loaded >= total) {
    if (downloadBar) {
      downloadBar = false;
      renderStatus(...lastStatus);
    }
    return;
  }
  if (!downloadStarted) {
    downloadStarted = performance.now();
    setTimeout(() => showDownload(downloadLatest.loaded, downloadLatest.total), DOWNLOAD_BAR_DELAY_MS);
  }
  if (performance.now() - downloadStarted < DOWNLOAD_BAR_DELAY_MS) return;
  if (lastStatus[1]) return; // an error is showing
  downloadBar = true;
  renderStatus(`Downloading Neovim… ${mb(loaded)} of ${mb(total)} MB`);
  const bar = document.createElement('progress');
  bar.max = total;
  bar.value = loaded;
  bar.setAttribute('aria-label', 'Download progress');
  statusEl.append(bar);
}

/** The "Trying the config from GitHub" hint is still to be shown (it waits for plugin installs and restarts). */
const TRIAL_HINT = `vimonline.trialHint@${profileId}`;
/** Set by the exit card's "Start again": the next load starts without the last session. */
const START_EMPTY = `vimonline.startEmpty@${profileId}`;
/** "Use it here" on a page that handed its profile to another: take it back right after the reload. */
const TAKE_OVER = `vimonline.takeOver@${profileId}`;

function storageSessionSet(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* storage blocked */ }
}

function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function sessionGet(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function storageSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode etc. */ }
}

/** Explain which keys the browser keeps in the current mode, and what to do instead. */
function showKeysHint(editor: Editor, hint: Hint, afterCtrlW = false): void {
  const s = editor.shortcuts;
  const lines: HintLine[] = [];
  if (afterCtrlW) lines.push('Ctrl+W nearly closed the tab. Staying on the page sent it to Neovim.');
  switch (s.mode) {
    case 'app':
      lines.push('Installed app: every key goes to Neovim, including Ctrl+W, Ctrl+T and Ctrl+N.');
      break;
    case 'locked':
      lines.push('Fullscreen: every key goes to Neovim. Hold Esc to leave fullscreen (or press F11).');
      break;
    case 'fullscreen':
    case 'tab':
      lines.push('Your browser keeps Ctrl+W, Ctrl+T and Ctrl+N for itself here.');
      if (keyboardLockSupported && s.mode === 'tab') {
        // installApp explains what to do when the browser isn't offering its install dialog.
        lines.push([
          'To get every key, ',
          { label: 'install', run: () => void installApp(editor) },
          ' Vim Online as an app or ',
          { label: 'go fullscreen', run: () => editor.toggleFullscreen() },
          ' (F11).',
        ]);
      }
      break;
  }
  hint.show(lines, [], () => {
    storageSet(KEYS_HINT_DISMISSED, '1');
    editor.focus();
  });
}

/** :VimOnlineInstall and the keys hint's install link: the browser's own install dialog, if it has one. */
async function installApp(editor: Editor): Promise<void> {
  if (editor.shortcuts.mode === 'app') {
    editor.message('Vim Online is already running as an installed app.');
    return;
  }
  const outcome = await install.prompt();
  if (outcome === 'accepted') {
    editor.message('Installed. Open Vim Online from your apps: every key, including Ctrl+W, goes to Neovim there.');
  } else if (outcome === 'unavailable') {
    editor.message(
      keyboardLockSupported
        ? "The browser isn't offering to install right now (it may already be installed). Try the install icon in the address bar, or the browser menu."
        : "This browser can't install Vim Online as an app. Chrome and Edge can.",
    );
  }
  editor.focus();
}

function showReconnectHint(editor: Editor, files: FileManager, hint: Hint): void {
  const n = files.pendingCount;
  if (!n) return;
  hint.show(
    [`${n} ${n === 1 ? 'file or folder' : 'files or folders'} from your disk need permission again before they can be opened.`],
    [{ label: 'Reconnect', run: () => void files.reconnect().finally(() => editor.focus()) }],
    () => editor.focus(),
  );
}

/** Drag & drop anywhere on the page. */
function bindDrop(files: FileManager, editor: Editor): void {
  let depth = 0;
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    depth++;
    dropEl.hidden = false;
  });
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) { depth = 0; dropEl.hidden = true; }
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    dropEl.hidden = true;
    files.handleDrop(e.dataTransfer!);
    editor.focus();
  });
}

/** Reload into safe mode (no user config), keeping everything else. */
function safeModeUrl(): string {
  const url = new URL(location.href);
  url.searchParams.set('safe', '');
  return url.href.replace('safe=', 'safe');
}

/**
 * Ask the browser to keep this site's storage (once there's something to keep: Firefox asks the
 * user), and say when it's nearly full or a save failed because it's full. Each is said once a load.
 */
function watchStorage(editor: Editor, home: HomeStore, hint: Hint, hadSavedFiles: boolean): void {
  if (hadSavedFiles) void keepStorage();
  let warned = false;
  const warn = (lines: string[]) => {
    if (warned) return;
    warned = true;
    const text = [...lines, 'Delete files you no longer need (old plugins, ~/files), or start over with :VimOnlineClearAll.'];
    if (hint.visible) editor.message(text.join(' '), true);
    else hint.show(text, [], () => editor.focus());
  };
  const check = async () => {
    const full = await storageNearlyFull();
    if (full) {
      warn([`Browser storage is almost full: ${formatBytes(full.usage)} of ${formatBytes(full.quota)} used. ` +
        'Files under ~ may stop saving.']);
    }
  };
  void check();
  setInterval(() => void check(), 10 * 60_000);
  home.onError = (e) => {
    console.error('saving files failed', e);
    if (isQuotaError(e)) warn(["Browser storage is full: the last changes under ~ couldn't be saved."]);
  };
}

function normalModeUrl(): string {
  const url = new URL(location.href);
  url.searchParams.delete('safe');
  return url.href;
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search);
  // ?fresh starts without loading anything saved (escape hatch if saved state breaks startup).
  const fresh = params.has('fresh');
  // ?safe starts without the user's config (-u NORC) but with their files and session.
  const safe = params.has('safe');
  // ?tutor (the about page's "Try the Vim tutorial") opens :Tutor once Neovim is up. It's taken off the
  // address now, so a reload doesn't open the tutorial again (the session reopens it where the user left
  // off), and the entry is marked as the editor's so a reload of the bare / stays in the editor.
  const tutor = params.has('tutor');
  if (tutor) {
    const url = new URL(location.href);
    url.searchParams.delete('tutor');
    history.replaceState(EDITOR_STATE, '', url.href.replace(/([?&])(fresh|safe|bare)=(?=&|$)/g, '$1$2'));
  }
  // "Start again" on the exit card: this one load skips the last session (a flag, not the URL, so
  // a later reload resumes as usual).
  const startEmpty = sessionGet(START_EMPTY) !== null;
  storageSessionSet(START_EMPTY, null);
  const home = new HomeStore();
  const links = new DiskLinks();

  // One page per profile (src/storage/profile-lock.ts), before anything saved is read. ?fresh saves
  // nothing, so it can run beside another page.
  const lock = !fresh && ProfileLock.supported ? new ProfileLock(profileId) : null;
  if (lock) {
    // Asked for the profile before the editor is set up: nothing to save yet; reloading lets go of
    // it and this page waits like any other. (Replaced once the editor saves files, below.)
    lock.onRequested = () => { location.reload(); };
    const takeOverNow = sessionGet(TAKE_OVER) !== null;
    storageSessionSet(TAKE_OVER, null);
    const acquired = lock.acquire(() => showStatus(
      'Vim Online is open in another tab or window. Close it there, or use it here: that one saves and stops.',
      false,
      { label: 'Use it here', run: () => { showStatus('Waiting for the other tab to save…'); lock.takeOver(); } },
    ));
    if (takeOverNow) lock.takeOver();
    await acquired;
  }

  // With the last session's screen to show (Editor.restoreScreen), the startup steps aren't worth a word.
  const quiet = !fresh && !startEmpty && loadLastScreen() !== null;
  showStatus(quiet ? null : 'Loading saved files…');
  let preload: PreloadEntry[] = [];
  let pendingLinks: Awaited<ReturnType<typeof preloadDiskLinks>>['pending'] = [];
  /** Something was saved by an earlier visit (so this browser's storage is worth keeping). */
  let hadSavedFiles = false;
  /** The saved files were read (not: ?fresh, or reading them failed). */
  let savedLoaded = false;
  if (!fresh) {
    // indexedDB.open() waits, with no event at all, while a deletion of the database is queued behind
    // a connection another tab still holds (:VimOnlineClearAll with Vim Online open elsewhere, e.g. a
    // tab from before tabs closed their connection for it). Say so instead of hanging silently; loading
    // carries on by itself once that tab closes.
    const stalled = setTimeout(() => showStatus(
      'Still waiting for saved files. If Vim Online is open in another tab or window, close it ' +
        '(its storage is being cleared) and this page will carry on.',
      true,
    ), 3000);
    try {
      preload = await home.load();
      savedLoaded = true;
      hadSavedFiles = preload.length > 0;
      clearTimeout(stalled);
      showStatus(quiet ? null : 'Loading saved files…');
      preload.push(...LiveUnsaved.preload());
      const disk = await preloadDiskLinks(links);
      preload.push(...disk.entries);
      pendingLinks = disk.pending;
    } catch (e) {
      clearTimeout(stalled);
      console.error('loading saved files failed', e);
      showStatus(`Couldn't load saved files (${errorText(e)}). Starting empty.`, true);
    }
  }

  // A config imported on the about page (its import dialog; storage/dropped-files.ts), in the user's own
  // profile: installed before Neovim starts, so it loads now, without the restart :VimOnlineConfigImport
  // needs. Only once the saved files are read: what it replaces is backed up from them.
  let imported: { name: string; files: number; backups: string[] } | null = null;
  if (!profileId && savedLoaded) {
    try {
      const config = await takeImportedConfig();
      if (config) {
        const backups = applyConfigBeforeStart(config, preload, home);
        await home.flush(); // before the worker takes the buffers
        installPluginsAfterRestart(); // vim-plug/Vundle: install its plugins once Neovim is up
        imported = { name: config.name, files: config.files.length, backups };
      }
    } catch (e) {
      console.error('installing the imported config failed', e);
      showStatus(`Couldn't install the imported config (${errorText(e)}).`, true);
    }
  }

  // /<owner>/<repo>: this page is a separate profile trying a config from GitHub. The first visit
  // downloads it into the profile's ~ before Neovim starts; later visits use that copy.
  let repoConfig: { marker: RepoConfigMarker | null; error?: string } | null = null;
  if (profileRepo) {
    repoConfig = { marker: readMarker(preload) };
    if (!repoConfig.marker) {
      try {
        const fetched = await fetchRepoConfig(new GitHub(), profileRepo, (t) => showStatus(t));
        const entries = repoConfigEntries(fetched);
        preload.push(...entries);
        if (!fresh) {
          for (const e of entries) home.writeFile(e.path, e.data!);
          await home.flush(); // before the worker takes the buffers
        }
        installPluginsAfterRestart(); // vim-plug/Vundle: install its plugins once Neovim is up
        repoConfig = { marker: fetched.marker };
        storageSessionSet(TRIAL_HINT, '1');
      } catch (e) {
        console.error('downloading the config failed', e);
        repoConfig.error = errorText(e);
      }
      showStatus(null);
    }
  }

  let hint: Hint;
  let files: FileManager;
  let plugins: PluginService;
  /** Save everything, then reload (optionally to another URL). Used after changing the config. */
  let restart = async (url = normalModeUrl()) => { location.href = url; };
  /** Store what Neovim has written so far (nothing to do in ?fresh mode). */
  let flushSaves = async () => {};
  /**
   * Save nothing more: :VimOnlineClearAll ran (the page is about to reload), or another page took
   * over this profile.
   */
  let savingStopped = false;
  const editor = new Editor(root, {
    preload,
    session: !fresh,
    emptySession: startEmpty,
    restoreScreen: !fresh && !startEmpty,
    pendingMounts: pendingLinks.map((l) => l.mount),
    extraArgs: safe ? ['-u', 'NORC'] : [],
    // The user's own profile only: a /<owner>/<repo> page shows that config's own start.
    intro: profileId === '',
    onStatus: (s) => showStatus(s),
    onCommand: (name) => {
      const run = (p: Promise<void>) => p.catch((e) => editor.message(errorText(e), true));
      switch (name) {
        case 'keys': showKeysHint(editor, hint); break;
        case 'open': run(files.openFiles()); break;
        case 'openfolder': run(files.openFolder()); break;
        case 'saveas': run(files.saveAs()); break;
        case 'download': run(files.download()); break;
        case 'reconnect': run(files.reconnect()); break;
        case 'configimport': run(importOwnConfig()); break;
        case 'configremove': run(confirmRemoveConfig(editor, () => restart())); break;
        case 'configupdate': run(updateConfigFromGitHub()); break;
        case 'configkeep': run(keepConfigFromGitHub()); break;
        case 'githubtoken': run(askForToken(editor, plugins)); break;
        case 'install': run(installApp(editor)); break;
        case 'clearall': run(confirmClearAll()); break;
      }
    },
  });
  const importOwnConfig = async () => {
    if (profileRepo) {
      editor.message(
        'This page runs a config from GitHub. To import your own, open ' +
          `${location.origin}${import.meta.env.BASE_URL}.`,
      );
      return;
    }
    await importConfig(editor, () => {
      installPluginsAfterRestart();
      return restart();
    });
  };
  const notTrying = () => editor.message(
    'This page runs your own config. To try one from GitHub, open ' +
      `${location.origin}${import.meta.env.BASE_URL}<owner>/<repo>.`,
  );
  const updateConfigFromGitHub = async () => {
    if (!profileRepo) return notTrying();
    const task = progress.task('Config');
    try {
      editor.message(`Checking github.com/${repoLabel(profileRepo)} for changes…`);
      const res = await updateRepoConfig(editor.nvim, plugins.gh, profileRepo, (t) => task(t));
      if (!res) {
        editor.message('The config is already up to date.');
        return;
      }
      editor.message(`Updated the config to ${commitLabel(res.to)}. Restarting…`);
      installPluginsAfterRestart();
      setTimeout(() => void restart(), 800);
    } finally {
      task.done();
    }
  };
  /** From a config tried from GitHub to the user's own editor at / (not the about page). */
  const toMyEditor = () => {
    editorNextAtRoot();
    return restart(mainProfileUrl());
  };
  const keepConfigFromGitHub = async () => {
    if (!profileRepo) return notTrying();
    // The user's own profile offers to install it (with backups), from this profile's copy.
    requestKeep(profileId);
    await toMyEditor();
  };

  const confirmClearAll = async () => {
    const choice = await showDialog<boolean>({
      title: 'Delete everything Vim Online has saved?',
      body: [
        'This deletes, in this browser: your files in ~ (your config and plugins too), saved sessions and ' +
          'unsaved changes, links to folders on your computer, configs you tried from GitHub, and settings ' +
          'such as zoom and your GitHub token.',
        'Files on your computer are not touched. The editor restarts as if you were opening it for the first ' +
          "time. This can't be undone.",
      ],
      buttons: [
        { label: 'Cancel', value: false, primary: true },
        { label: 'Delete everything and restart', value: true },
      ],
      cancelValue: false,
    });
    if (!choice) { editor.focus(); return; }
    savingStopped = true;
    editor.nvim.onFsChange = () => {};
    editor.shortcuts.stopGuardingClose();
    showStatus('Deleting saved data…');
    const { blocked } = await clearAllStorage();
    if (blocked) {
      showStatus(
        'Deleted. Vim Online is still open in another tab or window: close it, or it may save its files ' +
          'again, then restart.',
        true,
        { label: 'Restart', run: () => { location.href = mainProfileUrl(); } },
      );
      return;
    }
    location.href = mainProfileUrl();
  };

  editor.nvim.onDownload = showDownload;
  editor.nvim.onLazyFetch = showLazyFetch;
  // g:vimonline_start_page in the user's config: what / shows next time, like the about page's checkbox.
  // Only the user's own profile: a config tried from GitHub doesn't get to change their start page.
  editor.nvim.on('vimonline_start_page', ([page]) => {
    if (profileId || savingStopped) return;
    if (page === 'about' || page === 'editor') setStartPage(page);
    else editor.message(`g:vimonline_start_page: expected 'about' or 'editor', not ${JSON.stringify(page)}`, true);
  });
  hint = new Hint(document.body);
  // Even if the keys hint was dismissed before: this is the moment it's about. Never over another hint.
  editor.onCtrlWKept = () => { if (!hint.visible) showKeysHint(editor, hint, true); };
  files = new FileManager(editor.nvim, links, (text, error) => editor.message(text, error));
  files.setPending(pendingLinks);
  plugins = new PluginService(editor.nvim, progress,(text, error) => editor.message(text, error));
  const missingPlugins = watchMissingPlugins(editor, plugins, hint, () => restart());

  // Persist changes Neovim makes to its files. Never in ?fresh mode, so it can't clobber saved state.
  if (!fresh) {
    const sync = new FsSync(home, links, (msg) => editor.message(msg, true));
    editor.nvim.onFsChange = (c) => sync.apply(c);
    const live = new LiveUnsaved(editor.nvim);
    // Hot exit is on: closing the page loses nothing as long as the live copy can be written.
    editor.shortcuts.keepUnsaved = () => savingStopped || live.persist();
    // Hidden = switching tabs, minimising, or about to close. The live copy of unsaved buffers is
    // written synchronously (always completes); the full session save is best effort.
    const saveNow = () => {
      if (savingStopped) return;
      live.persist();
      editor.saveScreen();
      void editor.saveSession().then(() => sync.flush()).catch(() => {});
    };
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
    window.addEventListener('pagehide', saveNow);
    flushSaves = async () => {
      live.persist();
      await sync.flush();
    };
    if (lock) {
      // Another page asked for this profile: save everything, then stop this editor. If it took the
      // profile without waiting (this page didn't answer in time), anything saved now would overwrite
      // its files, so just stop.
      lock.onRequested = async (stolen) => {
        if (savingStopped) return;
        if (!stolen) {
          live.persist();
          editor.saveScreen();
          await Promise.race([editor.saveSession().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
          await sync.flush();
        }
        savingStopped = true;
        editor.nvim.onFsChange = () => {};
        editor.shortcuts.stopGuardingClose();
        editor.nvim.terminate();
        hint.hide();
        document.body.classList.add('nvim-exited');
        showStatus(
          'Vim Online is open in another tab or window now, so this one has stopped (they would ' +
            "overwrite each other's files).",
          false,
          { label: 'Use it here', run: () => { storageSessionSet(TAKE_OVER, '1'); location.reload(); } },
        );
      };
    }
    restart =async (url = normalModeUrl()) => {
      showStatus('Restarting…');
      // A stuck config means Neovim won't answer; don't let that block the restart.
      await Promise.race([editor.saveSession().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      await sync.flush();
      live.persist();
      location.href = url;
    };
  }
  bindDrop(files, editor);

  let started = false;
  editor.nvim.onExit = (code) => {
    if (!started) {
      showStatus(
        `Neovim stopped while starting (code ${code}). Your config may be the cause.`,
        true,
        { label: 'Start in safe mode', run: () => { location.href = safeModeUrl(); } },
      );
      return;
    }
    editor.shortcuts.stopGuardingClose();
    hint.hide();
    showStatus(null);
    document.body.classList.add('nvim-exited');
    // Neovim saved the session on its way out (VimLeavePre); make sure those writes are stored first.
    const relaunch = (go: () => void) => () => void flushSaves().finally(go);
    const startAgain = {
      label: 'Start again',
      run: relaunch(() => {
        storageSessionSet(START_EMPTY, '1');
        location.reload();
      }),
    };
    // Browsers only let a page close a tab that a script opened, or one whose history is just this
    // page (the HTML spec's "script-closable"; Chrome, Firefox and Safari all follow it); an installed
    // app's window always closes. The option is only offered then. A tab opened by a script on another
    // site looks like neither (COOP cuts `opener`), so it misses out. If the page is still here after
    // closing anyway, say so.
    const canClose = editor.shortcuts.mode === 'app' || window.opener != null || history.length === 1;
    const close = {
      label: 'Close',
      run: async () => {
        await flushSaves().catch(() => {});
        window.close();
        await new Promise((r) => setTimeout(r, 300));
        return 'The browser won\'t let this page close its tab. Close it yourself.';
      },
    };
    const safeMode = { label: 'Start in safe mode', small: true, run: relaunch(() => { location.href = safeModeUrl(); }) };
    const about = { label: 'Go to homepage', small: true, run: relaunch(() => { location.href = new URL('about', rootUrl()).href; }) };
    const title = code === 0 ? 'Neovim has exited' : `Neovim exited with code ${code}`;
    if (fresh) {
      // Nothing was saved, so there's no session to resume: a reload starts fresh again.
      showExitScreen({
        title,
        lines: ['This was a fresh start, so nothing was saved.'],
        primary: { label: 'Start again', run: () => location.reload() },
        others: [...(canClose ? [close] : []), about],
      });
      return;
    }
    showExitScreen({
      title,
      lines: ['Your files and session are saved.'],
      primary: { label: 'Resume session', run: relaunch(() => location.reload()) },
      others: [startAgain, ...(canClose ? [close] : []), ...(safe ? [] : [safeMode]), about],
    });
  };
  watchStartup(editor, {
    safeMode: safe,
    // Plugin managers download at startup; errors are expected until the plugins are there.
    busy: () => plugins.busy,
    expectErrors: () => missingPlugins.pluginsMissing(),
    offerSafeMode: (reason) => hint.show(
      [reason, 'If it gets in the way, safe mode starts without your config so you can fix it with :VimOnlineConfig.'],
      [{ label: 'Start in safe mode', run: () => void restart(safeModeUrl()) }],
      () => editor.focus(),
    ),
  });

  await editor.start();
  started = true;
  if (tutor) {
    // After VimEnter's autocmds (session.lua restores the last session then), so it opens on top of it.
    void editor.nvim.lua(`local open = function() vim.schedule(function() vim.cmd('Tutor') end) end
      if vim.v.vim_did_enter == 1 then open() else vim.api.nvim_create_autocmd('VimEnter', { once = true, callback = open }) end`, [])
      .catch((e) => editor.message(`Could not open the tutorial: ${errorText(e)}`, true));
  }
  if (!fresh) watchStorage(editor, home, hint, hadSavedFiles);
  if (fresh) editor.message('Started fresh: saved files were not loaded, and changes will not be saved.');
  if (safe) {
    hint.show(
      ['Safe mode: your config was not loaded. Fix it with :VimOnlineConfig, then leave safe mode.'],
      [{ label: 'Leave safe mode', run: () => void restart(normalModeUrl()) }],
      () => editor.focus(),
    );
  }
  // Files opened from the OS with the installed app (manifest file_handlers).
  onLaunchFiles((handles) => {
    files.openHandles(handles).catch((e) => editor.message(errorText(e), true));
  });
  if (imported) {
    const tidy = (p: string) => p.replace(/^\/home\/user/, '~');
    editor.message(
      `Imported your config (${imported.name}${imported.files > 1 ? `, ${imported.files} files` : ''}).` +
        (imported.backups.length ? ` Your old one was backed up to ${imported.backups.map(tidy).join(', ')}.` : ''),
    );
  }
  // Files dropped on the about page, which reloaded into the editor (storage/dropped-files.ts). That page
  // is the user's own profile's.
  if (!profileId) {
    void takeDropped()
      .then((items) => files.openDropped(items))
      .catch((e) => editor.message(`Could not open the dropped files: ${errorText(e)}`, true));
  }
  onAppUpdated(() => hint.show(
    ['A new version of Vim Online is ready.'],
    [{ label: 'Reload', run: () => void restart(location.href) }],
    () => editor.focus(),
  ));
  let repoHint = false;
  if (repoConfig && profileRepo) {
    const label = `github.com/${repoLabel(profileRepo)}`;
    const mine = { label: 'Back to my config', run: () => void toMyEditor() };
    if (repoConfig.error) {
      repoHint = true;
      hint.show(
        [`Couldn't load the config from ${label}: ${repoConfig.error}`],
        [{ label: 'Try again', run: () => void restart(location.href) }, mine],
        () => editor.focus(),
      );
    } else if (repoConfig.marker && sessionGet(TRIAL_HINT)) {
      // Just downloaded. Plugin installs, their restart and startup error hints come first.
      repoHint = true;
      const m = repoConfig.marker;
      const showTrialHint = () => {
        if (hint.visible || plugins.busy || missingPlugins.pluginsMissing()) {
          setTimeout(showTrialHint, 2000);
          return;
        }
        storageSessionSet(TRIAL_HINT, null);
        hint.show(
          [
            `Trying the config from ${label} (${shortCommit(m.commit)}).`,
            'This page keeps its own files and session; your own config is untouched.',
            ...(m.submodules ? ["Its git submodules weren't downloaded."] : []),
          ],
          [{ label: 'Keep this config', run: () => void keepConfigFromGitHub() }, mine],
          () => editor.focus(),
        );
      };
      setTimeout(showTrialHint, 1500);
    } else if (repoConfig.marker) {
      editor.message(
        `Config from ${label} (${shortCommit(repoConfig.marker.commit)}). ` +
          ':VimOnlineConfigUpdate gets new commits, :VimOnlineConfigKeep makes it yours.',
      );
    }
  }
  // Coming back from a trial profile's :VimOnlineConfigKeep: offer to install its config.
  const keepFrom = !profileId && !fresh ? takeKeepRequest() : null;
  if (keepFrom) {
    const c = await configFromProfile(keepFrom).catch(() => null);
    if (c) {
      void askToApplyConfig(editor, c, () => {
        installPluginsAfterRestart();
        return restart();
      });
    } else {
      editor.message(`Couldn't find the config from ${keepFrom} any more.`, true);
    }
  } else if (repoHint) {
    // That hint matters more here than the ones below.
  } else if (files.pendingCount) {
    showReconnectHint(editor, files, hint);
  } else if (editor.shortcuts.reservedKeysLost && !editor.mobileKeysVisible && !storageGet(KEYS_HINT_DISMISSED)) {
    // (Touch devices have the extra keys row instead: its Ctrl reaches Neovim in every mode.)
    showKeysHint(editor, hint);
  }

  // Handy for debugging from the devtools console.
  Object.assign(window, { editor, files, home, links, plugins });
}

if (!crossOriginIsolated) {
  // The host doesn't send COOP/COEP. The service worker adds them, after one reload.
  showStatus('Setting up…');
  void isolateWithServiceWorker().then((reloading) => {
    if (reloading) return;
    showStatus(
      'This page is not cross-origin isolated, so Neovim cannot run. ' +
      'Serve it with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
      true,
    );
  });
} else if (import.meta.env.DEV && new URLSearchParams(location.search).has('bare')) {
  // Neovim as downloaded, without our Lua or page features (src/bare.ts), for comparing against.
  void import('./bare').then(({ startBare }) => startBare(root, statusEl)).catch((e) => {
    console.error(e);
    showStatus(`Neovim failed to start: ${errorText(e)}`, true);
  });
} else {
  registerServiceWorker(progress);
  boot().catch((e) => {
    console.error(e);
    showStatus(`Neovim failed to start: ${errorText(e)}`, true);
  });
}
