// Installable app: service worker registration, the install prompt and files opened from the OS.

import type { Progress, ProgressTask } from '../ui/progress';

const RELOADED_KEY = 'vimonline.isolationReload';
/** Wait this long after startup before downloading the rest of Neovim's runtime in the background. */
const WARM_DELAY_MS = 5000;

/** Service workers only run in production builds (in dev they'd cache Vite's modules). */
const swEnabled = import.meta.env.PROD && 'serviceWorker' in navigator;

function register(): Promise<ServiceWorkerRegistration> {
  const base = import.meta.env.BASE_URL;
  return navigator.serviceWorker.register(`${base}sw.js`, { scope: base });
}

/**
 * For the about page: the service worker caches the site (the about page and the editor) so both open
 * offline later, the about page included for someone who never opened the editor.
 */
export function registerForOffline(): void {
  if (swEnabled) register().catch((e) => console.warn('service worker registration failed', e));
}

let appUpdated = false;
const updateListeners = new Set<() => void>();

/** Call `fn` once a new version of the app is installed and a reload would start it. */
export function onAppUpdated(fn: () => void): void {
  if (appUpdated) fn();
  else updateListeners.add(fn);
}

/** Register the service worker in the background (offline cache). */
export function registerServiceWorker(progress: Progress): void {
  if (!swEnabled) return;
  // The service worker reports its background download ('warm') as it goes.
  let task: ProgressTask | null = null;
  navigator.serviceWorker.addEventListener('message', (ev) => {
    const msg = ev.data as { type?: string; done: number; total: number } | null;
    if (msg?.type !== 'warm-progress') return;
    if (msg.done >= msg.total) {
      task?.done();
      task = null;
      return;
    }
    task ??= progress.task('Neovim runtime for offline use', { background: true });
    task(`${Math.floor((msg.done / msg.total) * 100)}%`);
  });
  // The page comes from the cache (see sw.js), so a new deploy shows up as a new service worker taking
  // over this page. Not on the first visit: then the first service worker takes over, nothing changed.
  if (navigator.serviceWorker.controller) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      appUpdated = true;
      for (const fn of updateListeners) fn();
    }, { once: true });
  }
  try { sessionStorage.removeItem(RELOADED_KEY); } catch { /* storage blocked */ }
  register().catch((e) => console.warn('service worker registration failed', e));
  // Neovim's runtime files load lazily; once startup is done, have the rest fetched for offline use.
  void navigator.serviceWorker.ready.then((reg) => {
    setTimeout(() => reg.active?.postMessage({ type: 'warm' }), WARM_DELAY_MS);
  });
}

/**
 * The page isn't cross-origin isolated (the host doesn't send COOP/COEP). The service worker adds
 * those headers, so once it controls the page a reload fixes it. Returns false when that can't
 * help (no service worker, or we already tried), so the caller shows the error instead.
 */
export async function isolateWithServiceWorker(): Promise<boolean> {
  if (!swEnabled) return false;
  try {
    if (sessionStorage.getItem(RELOADED_KEY)) return false;
    sessionStorage.setItem(RELOADED_KEY, '1');
  } catch {
    return false; // can't guard against a reload loop
  }
  try {
    await register();
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
      });
    }
  } catch (e) {
    console.warn('service worker registration failed', e);
    return false;
  }
  location.reload();
  return true;
}

// --- Install prompt -------------------------------------------------------------------------

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let installEvent: BeforeInstallPromptEvent | null = null;
const installListeners = new Set<() => void>();

// Chromium fires this when the app can be installed. We never prompt on our own: the event is kept
// for the install button in the keys hint and :VimOnlineInstall.
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e as BeforeInstallPromptEvent;
  for (const fn of installListeners) fn();
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  for (const fn of installListeners) fn();
});

export const install = {
  /** Can we show the browser's install dialog right now? */
  get available(): boolean {
    return installEvent !== null;
  },
  onChange(fn: () => void): void {
    installListeners.add(fn);
  },
  /** Show the browser's install dialog. Needs a user gesture. */
  async prompt(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const e = installEvent;
    if (!e) return 'unavailable';
    installEvent = null; // each event can prompt only once
    await e.prompt();
    const { outcome } = await e.userChoice;
    return outcome;
  },
};

// --- Files opened with the installed app ("Open with Vim Online") ------------------------

interface LaunchParams {
  files: readonly FileSystemHandle[];
}
interface LaunchQueue {
  setConsumer(fn: (params: LaunchParams) => void): void;
}

/** Call `open` with the files the OS asks the installed app to open (manifest file_handlers). */
export function onLaunchFiles(open: (handles: FileSystemHandle[]) => void): void {
  const queue = (window as Window & { launchQueue?: LaunchQueue }).launchQueue;
  queue?.setConsumer((params) => {
    if (params.files.length) open([...params.files]);
  });
}
