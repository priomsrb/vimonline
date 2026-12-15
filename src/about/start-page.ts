// Whether / shows the about page or the editor. index.html makes the choice itself, before anything is
// drawn (an inline script, so the editor's screen never flashes up first): keep it in step with these.
//
// The editor starts directly for a config from GitHub (/<owner>/<repo>), ?fresh / ?safe / ?bare / ?tutor, the
// installed app, a history entry that is the editor (a reload, or Back/Forward to it), or when the user
// chose "Always start the editor" (the checkbox, or g:vimonline_start_page in their config).

/** 'editor': always start the editor at /. 'about' or unset: show the about page. */
export const START_PAGE_KEY = 'vimonline.startPage';
/** Set once the editor has started in this browser: the about page then offers "Always start the editor". */
export const EDITOR_OPENED_KEY = 'vimonline.editorOpened';
/** One-shot, per tab: the next load of / is the editor (set by /about, which can't push / as the editor). */
export const OPEN_EDITOR_KEY = 'vimonline.openEditor';
/** history.state of the editor's entry at /, so a reload stays in the editor and Back returns to the about page. */
export const EDITOR_STATE = { vimonline: 'editor' } as const;

export type StartPage = 'about' | 'editor';

/** The app's root, /, where the editor (or the about page) lives. */
export const rootUrl = (): string => new URL(import.meta.env.BASE_URL, location.href).href;

export function alwaysEditor(): boolean {
  try { return localStorage.getItem(START_PAGE_KEY) === 'editor'; } catch { return false; }
}

export function setStartPage(page: StartPage): void {
  try { localStorage.setItem(START_PAGE_KEY, page); } catch { /* storage unavailable: nothing to remember */ }
}

/** Has the editor been opened in this browser before? Older visits only left their last screen behind. */
export function editorOpenedBefore(): boolean {
  try {
    if (localStorage.getItem(EDITOR_OPENED_KEY)) return true;
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.startsWith('vimonline.lastScreen')) return true;
  } catch { /* storage unavailable */ }
  return false;
}

export function markEditorOpened(): void {
  try { localStorage.setItem(EDITOR_OPENED_KEY, '1'); } catch { /* storage unavailable */ }
}

/**
 * Go from the about page to the editor, as a new history entry so Back returns to the about page.
 * At / that entry is pushed here and loaded with a reload (the address stays /); from /about, a
 * one-shot flag tells index.html to mark the next entry as the editor's.
 */
export function openEditor(): void {
  const root = rootUrl();
  if (location.href.split(/[?#]/)[0] === root) {
    history.pushState(EDITOR_STATE, '', root);
    location.reload();
    return;
  }
  editorNextAtRoot();
  location.href = root;
}

/** The next load of / in this tab is the editor, as its own history entry (from any other address). */
export function editorNextAtRoot(): void {
  try { sessionStorage.setItem(OPEN_EDITOR_KEY, '1'); } catch { /* the editor may show the about page again */ }
}
