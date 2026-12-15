// A live copy of Neovim's unsaved buffers and window views (cursor, scroll), kept on the page so it
// can be saved synchronously when the page is left. (A save that has to go through Neovim can't
// finish during unload.)
// Fed by session.lua's 'vimonline_unsaved' notifications; read back at the next startup.

import type { NvimClient } from '../nvim/client';
import type { PreloadEntry } from '../nvim/shared';
import { profileKey } from './profile';

const KEY = profileKey('vimonline.liveUnsaved');
/** Where session.lua looks for it (stdpath('state')/vimonline/live.json). */
const LIVE_PATH = '/home/user/.local/state/nvim/vimonline/live.json';

interface LiveBuffer {
  /** Neovim's buffer number: session.lua matches unnamed buffers to their windows by it. */
  buf: number;
  name: string;
  lines: string[];
}

/** Where a window's cursor and scroll are (session.lua's view_entry). */
interface LiveView {
  tab: number;
  win: number;
  name: string;
  view: Record<string, number>;
}

export class LiveUnsaved {
  private readonly buffers = new Map<number, LiveBuffer>();
  /** By `${tab}:${win}`. */
  private views = new Map<string, LiveView>();
  /** Until Neovim has used the previous copy, leaving must not overwrite it. */
  private restored = false;

  constructor(nvim: NvimClient) {
    nvim.on('vimonline_unsaved', (args) => this.apply(args));
  }

  /** The copy written when the page was last left, as a file to preload for session.lua. */
  static preload(): PreloadEntry[] {
    const json = read();
    return json ? [{ path: LIVE_PATH, data: new TextEncoder().encode(json) }] : [];
  }

  /**
   * Write the copy now. Synchronous, so it works while the page is being unloaded. False when it
   * couldn't be written: the next visit then only has the periodic save, up to 5 s old.
   */
  persist(): boolean {
    // Not restored yet: the previous copy stays (and keys typed meanwhile are still queued).
    if (!this.restored) return true;
    const buffers = [...this.buffers.values()];
    const views = [...this.views.values()];
    try {
      // No `buffers` when nothing is unsaved: session.lua then falls back to its own stash.
      if (buffers.length || views.length) {
        localStorage.setItem(KEY, JSON.stringify({ savedAt: Date.now(), buffers: buffers.length ? buffers : undefined, views }));
      } else {
        localStorage.removeItem(KEY);
      }
      return true;
    } catch (e) {
      // Over quota (very large unsaved buffers), or storage blocked.
      console.warn('could not keep unsaved changes for the next visit', e);
      return false;
    }
  }

  private apply(args: unknown[]): void {
    const [kind, buf] = args as [string, number];
    switch (kind) {
      case 'full': {
        const [, , name, lines] = args as [string, number, string, string[]];
        this.buffers.set(buf, { buf, name, lines });
        break;
      }
      case 'lines': {
        const [, , first, last, lines] = args as [string, number, number, number, string[]];
        const b = this.buffers.get(buf);
        if (!b) break;
        // splice(...spread) overflows the stack for huge pastes; concat doesn't.
        if (lines.length < 10_000) b.lines.splice(first, last - first, ...lines);
        else b.lines = b.lines.slice(0, first).concat(lines, b.lines.slice(last));
        break;
      }
      case 'drop':
        this.buffers.delete(buf);
        break;
      case 'view': {
        const v = args[1] as LiveView;
        this.views.set(`${v.tab}:${v.win}`, v);
        break;
      }
      case 'views': {
        // An empty Lua table may arrive as {} rather than [].
        const list = Array.isArray(args[1]) ? (args[1] as LiveView[]) : [];
        this.views = new Map(list.map((v) => [`${v.tab}:${v.win}`, v]));
        break;
      }
      case 'restored':
        // Neovim has applied the previous copy; from now on our copy is the newest.
        this.restored = true;
        this.persist();
        break;
    }
  }
}

function read(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}
