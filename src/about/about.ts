// The about page: at /about, and at / unless the editor starts directly (start-page.ts, index.html).
import './about.css';
import { registerForOffline } from '../pwa/pwa';
import { EDITOR_STATE, alwaysEditor, editorOpenedBefore, openEditor, setStartPage } from './start-page';
import { readDrop, saveDropped, saveImportedConfig } from '../storage/dropped-files';

document.title = 'Vim Online: real Neovim in your browser';
document.documentElement.dataset.page = 'about';
// The page's text is in the HTML already, in #about (content.html, put there by vite.config.ts, so search
// engines and link previews see it without running this). index.html's editor elements (#editor, #status,
// #drop) go: this page is all there is.
const about = document.getElementById('about');
if (!about) throw new Error('#about is missing: the vimonline-about-html plugin in vite.config.ts puts it in the page');
document.body.replaceChildren(...about.childNodes);

/**
 * Set the service worker up from this page too, so it opens offline even for someone who never opened the
 * editor. Off for the launch: installing it also downloads the editor (~3.5 MB) for every visitor who only
 * reads this page. Without it, opening the editor installs the service worker, which caches this page too.
 */
const PREPARE_OFFLINE = false;
if (PREPARE_OFFLINE) registerForOffline();

// "Always start the editor", once the editor has been used in this browser.
const always = document.querySelector<HTMLLabelElement>('.always')!;
const box = document.getElementById('always') as HTMLInputElement;
if (editorOpenedBefore() || alwaysEditor()) {
  always.hidden = false;
  box.checked = alwaysEditor();
  box.addEventListener('change', () => setStartPage(box.checked ? 'editor' : 'about'));
}

// "Works best in Chrome or Edge" under "Open the editor", where it's news: browsers that aren't Chromium (only
// Chromium has navigator.userAgentData) miss disk-linked files, the app install and Keyboard Lock. Not on
// iPhones and iPads, where every browser is Safari underneath and Chrome would do no better.
const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands;
const chromium = brands?.some((b) => b.brand === 'Chromium') ?? false;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (!chromium && !ios) document.querySelector<HTMLElement>('.browser-note')!.hidden = false;

// "Open the editor" links: a new history entry at /, so Back comes back here. Clicks that open a new tab
// or window (modifier keys, middle button) go as plain links.
document.addEventListener('click', (e) => {
  const link = (e.target as Element).closest('a[data-editor]');
  if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  openEditor();
});

// :VimOnlineConfigImport in the features: the editor's import dialog, here. Its code loads on the first click.
// The config is kept in IndexedDB for the editor, which installs it before Neovim starts (main.ts), so it
// loads straight away, with no confirmation and no restart. (Without this script the link opens the editor.)
// The code starts loading when the pointer or focus reaches the link; while a click still waits for it the
// link pulses, with a busy cursor, so a slow connection doesn't look like a dead link.
let importUi: Promise<typeof import('../config/import-ui')> | null = null;
let importUiLoaded = false;
function loadImportUi(): Promise<typeof import('../config/import-ui')> {
  // Not kept when it fails: a later click tries again (back online, say).
  return importUi ??= import('../config/import-ui').then(
    (m) => { importUiLoaded = true; return m; },
    (err) => { importUi = null; throw err; },
  );
}
for (const type of ['pointerover', 'focusin', 'touchstart'] as const) {
  document.addEventListener(type, (e) => {
    if ((e.target as Element).closest?.('a[data-import]')) void loadImportUi().catch(() => { /* said on click */ });
  }, { passive: true });
}
let importing = false;
document.addEventListener('click', (e) => {
  const link = (e.target as Element).closest('a[data-import]');
  if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  if (importing) return;
  importing = true;
  void (async () => {
    say(''); // an error from an earlier try
    const loading = loadImportUi();
    // Already here (loaded on hover): straight to the dialog, without a message flashing up.
    if (!importUiLoaded) {
      link.setAttribute('aria-busy', 'true');
      document.documentElement.classList.add('busy');
    }
    let ui: typeof import('../config/import-ui');
    try {
      ui = await loading;
    } finally {
      link.removeAttribute('aria-busy');
      document.documentElement.classList.remove('busy');
    }
    const config = await ui.askForConfig();
    if (!config) return;
    await saveImportedConfig(config);
    openEditor();
  })()
    .catch((err) => {
      console.error('importing the config failed', err);
      const offline = !navigator.onLine ? ' You seem to be offline.' : '';
      say(`Could not import the config: ${err instanceof Error ? err.message : String(err)}.${offline}`, true);
    })
    .finally(() => { importing = false; });
});
/** A message on the command line, as Vim shows one (only errors now); '' clears it. */
function say(text: string, error = false): void {
  const msg = document.getElementById('msg')!;
  msg.textContent = text;
  msg.classList.toggle('error', error);
}
/** The import dialog is open: keys and drops are its own. */
const dialogOpen = () => document.querySelector('.dialog-backdrop') !== null;

// Forward to the editor's entry can stay in this document (see start.ts): load the page again for it.
addEventListener('popstate', () => { if (history.state?.vimonline === EDITOR_STATE.vimonline) location.reload(); });

// Files dropped anywhere on the page open in the editor: kept in IndexedDB across the reload into it
// (src/storage/dropped-files.ts), and opened by main.ts once Neovim is up.
const drop = document.createElement('div');
drop.id = 'file-drop';
drop.hidden = true;
drop.innerHTML = '<div>Drop files or folders to edit them</div>';
document.body.append(drop);
let dragDepth = 0;
const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
addEventListener('dragenter', (e) => {
  if (!hasFiles(e) || dialogOpen()) return;
  dragDepth++;
  drop.hidden = false;
});
addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; drop.hidden = true; }
});
addEventListener('dragover', (e) => {
  if (!hasFiles(e) || dialogOpen()) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
});
addEventListener('drop', (e) => {
  if (!hasFiles(e) || dialogOpen()) return;
  e.preventDefault();
  dragDepth = 0;
  drop.hidden = true;
  // Disk handles only where the editor can use them (File System Access API, as FileManager does).
  void readDrop(e.dataTransfer!, 'showOpenFilePicker' in window)
    .then(async (items) => { if (items.length) await saveDropped(items); })
    .catch((err) => console.error('could not keep the dropped files', err))
    .finally(openEditor);
});

// Line numbers for the gutter, and a statusline that follows the scroll.
const gutter = document.querySelector<HTMLElement>('.gutter')!;
const buffer = document.querySelector<HTMLElement>('.buffer')!;
const lh = parseFloat(getComputedStyle(document.documentElement).lineHeight);
function numbers(): void {
  const n = Math.ceil(buffer.scrollHeight / lh);
  gutter.innerHTML = Array.from({ length: n }, (_, i) => `<span>${i + 1}</span>`).join('');
}
numbers();
addEventListener('resize', numbers);
const pos = document.getElementById('pos')!;
addEventListener('scroll', () => {
  const max = document.documentElement.scrollHeight - innerHeight;
  const y = scrollY;
  pos.textContent = y < 4 ? 'Top' : y >= max - 4 ? 'Bot' : Math.round((y / max) * 100) + '%';
}, { passive: true });

// A few Vim keys, for fun.
const cmd = document.getElementById('cmd')!;
// A section picked in the tabline: light up its title for a moment, so it's clear where the page went.
document.querySelector('.tabline')!.addEventListener('click', (e) => {
  const href = (e.target as Element).closest('a')?.getAttribute('href');
  const title = href?.startsWith('#') ? document.getElementById(href.slice(1))?.querySelector('h2') : null;
  if (!title) return;
  title.classList.remove('flash');
  void title.offsetWidth; // restart the animation when the same tab is clicked again
  title.classList.add('flash');
});
document.addEventListener('animationend', (e) => (e.target as Element).classList.remove('flash'));
const input = cmd.querySelector('input')!;
const mode = document.getElementById('mode')!;
let g = false;
function closeCmd(): void {
  cmd.classList.remove('open');
  mode.textContent = 'NORMAL';
  mode.classList.remove('cmd');
  input.value = '';
}
// j/k/Ctrl+D/Ctrl+U scroll like the arrow keys: each press moves where the page is heading, and the page
// glides there a frame at a time. (A smooth scrollBy restarts its glide on every key repeat, so a held key
// would barely move the page.)
let scrollTarget: number | null = null;
let scrollFrame = 0;
let lastFrame = 0;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
function scrollByKey(dy: number): void {
  const max = document.documentElement.scrollHeight - innerHeight;
  scrollTarget = Math.max(0, Math.min(max, (scrollTarget ?? scrollY) + dy));
  if (reducedMotion.matches) {
    scrollTo({ top: scrollTarget, behavior: 'instant' });
    scrollTarget = null;
  } else if (!scrollFrame) {
    lastFrame = performance.now();
    scrollFrame = requestAnimationFrame(glide);
  }
}
function glide(now: number): void {
  scrollFrame = 0;
  if (scrollTarget === null) return;
  const left = scrollTarget - scrollY;
  if (Math.abs(left) < 1) {
    scrollTo({ top: scrollTarget, behavior: 'instant' });
    scrollTarget = null;
    return;
  }
  // About a third of the way each 60 Hz frame, whatever the frame rate: quick to start, gentle to stop.
  const part = 1 - Math.pow(0.68, (now - lastFrame) / 16.7);
  lastFrame = now;
  const step = left * Math.min(1, part);
  // At least a pixel, or rounding to whole pixels could hold the page short of the target.
  scrollTo({ top: scrollY + (Math.abs(step) < 1 ? Math.sign(left) : step), behavior: 'instant' });
  scrollFrame = requestAnimationFrame(glide);
}
// The wheel, touch or the scrollbar take over from a glide.
for (const type of ['wheel', 'touchstart', 'mousedown'] as const) {
  addEventListener(type, () => { scrollTarget = null; }, { passive: true });
}
addEventListener('keydown', (e) => {
  if (dialogOpen()) return;
  if (e.target === input) {
    if (e.key === 'Escape') closeCmd();
    if (e.key === 'Enter') {
      const v = input.value.trim();
      if (/^(q|q!|wq|x|e|edit)$/.test(v)) openEditor();
      else if (/^\d+$/.test(v)) scrollTo(0, (+v - 1) * lh);
      else if (/^h(elp)?\b/.test(v)) location.href = 'https://github.com/priomsrb/vimonline#readme';
      closeCmd();
    }
    return;
  }
  if (e.target === box) return;
  // Ctrl+D / Ctrl+U scroll half a page, as in Vim (instead of bookmark / view source).
  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'd' || e.key === 'u')) {
    e.preventDefault();
    scrollByKey((e.key === 'd' ? 1 : -1) * innerHeight / 2);
    g = false;
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (k === 'j') scrollByKey(lh * 2);
  else if (k === 'k') scrollByKey(-lh * 2);
  else if (k === 'd') scrollByKey(innerHeight / 2);
  else if (k === 'u') scrollByKey(-innerHeight / 2);
  else if (k === 'G') scrollTo(0, document.documentElement.scrollHeight);
  else if (k === 'g') { if (g) scrollTo(0, 0); g = !g; return; }
  else if (k === ':') { e.preventDefault(); cmd.classList.add('open'); mode.textContent = 'COMMAND'; mode.classList.add('cmd'); input.focus(); }
  else if (k === 'i') openEditor();
  g = false;
});
