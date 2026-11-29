// The screen as it was when the page was last hidden or closed, shown on the next load until Neovim
// has drawn its own (see Editor.restoreScreen). Saved synchronously on pagehide/visibilitychange, so
// it's in localStorage, best-effort like prefs.ts.

import type { ScreenSnapshot } from '../ui/renderer';
import { prefGet, prefRemove, prefSet } from './prefs';
import { profileKey } from './profile';

/** index.html reads it too, before the app loads (background colour, no "Loading…"). */
const KEY = profileKey('vimanywhere.lastScreen');
const VERSION = 1;

export interface LastScreen {
  screen: ScreenSnapshot;
  /** 'guifont' and 'linespace', so the cells are the same size. */
  guifont: string;
  linespace: number;
  padding: { top: number; right: number; bottom: number; left: number };
  /** g:vimanywhere_padding_follow_cells */
  followCells: boolean;
  title: string;
}

export function loadLastScreen(): LastScreen | null {
  const raw = prefGet(KEY);
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as { v?: number } & LastScreen;
    return saved.v === VERSION && saved.screen?.lines ? saved : null;
  } catch {
    return null;
  }
}

export function saveLastScreen(s: LastScreen): void {
  prefSet(KEY, JSON.stringify({ v: VERSION, ...s }));
}

export function clearLastScreen(): void {
  prefRemove(KEY);
}
