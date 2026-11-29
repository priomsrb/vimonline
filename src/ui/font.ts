// 'guifont' parsing and the zoom keys (Ctrl/Cmd +/-/0, Ctrl+wheel).
//
// 'guifont' follows the other Neovim GUIs: a comma-separated list of fonts, each `Name:hSIZE`, with
// spaces in names written as `\ ` or `_` (e.g. `set guifont=Cascadia\ Code,Consolas:h12`). The size is
// in points, as in gVim/nvim-qt/Neovide; we draw in CSS px (1pt = 4/3 px). Other `:` options are ignored.

import { DEFAULT_FONT, type FontSettings } from './renderer';
import { prefGet, prefRemove, prefSet } from '../storage/prefs';

const PX_PER_PT = 4 / 3;
/** Point size used when 'guifont' gives none. */
export const DEFAULT_SIZE_PT = DEFAULT_FONT.size / PX_PER_PT;
const MIN_PT = 4;
const MAX_PT = 72;

export interface Guifont {
  /** Font names in order; empty means the default family. */
  names: string[];
  /** Size in points; null when no entry gives one. */
  size: number | null;
}

/** Split on commas, keeping `\,` inside names. */
function splitList(value: string): string[] {
  return value.split(/(?<!\\),/).map((s) => s.replace(/\\,/g, ',').trim()).filter(Boolean);
}

export function parseGuifont(value: unknown): Guifont {
  const out: Guifont = { names: [], size: null };
  if (typeof value !== 'string' || value.trim() === '*') return out;
  for (const entry of splitList(value)) {
    const [rawName, ...opts] = entry.split(':');
    const name = rawName.replace(/\\ /g, ' ').replace(/_/g, ' ').trim();
    if (name && name !== '*') out.names.push(name);
    for (const o of opts) {
      const m = /^h(\d+(?:\.\d+)?)$/.exec(o.trim());
      if (m && out.size === null) out.size = Number(m[1]);
    }
  }
  return out;
}

/** What the renderer draws for a 'guifont' value (and 'linespace', extra px per line). */
export function fontSettings(g: Guifont, linespace: number): FontSettings {
  const quoted = g.names.map((n) => `"${n.replace(/["\\]/g, '')}"`);
  return {
    family: [...quoted, DEFAULT_FONT.family].join(', '),
    size: (g.size ?? DEFAULT_SIZE_PT) * PX_PER_PT,
    lineHeight: DEFAULT_FONT.lineHeight,
    lineSpace: Math.max(0, linespace),
  };
}

/** `value` with its size set to `pt` on every entry (added to the first one if none has a size). */
export function withSize(value: string, pt: number): string {
  const size = `h${Math.round(pt * 100) / 100}`;
  const entries = typeof value === 'string' && value.trim() !== '*' ? splitList(value) : [];
  if (!entries.length) return `:${size}`;
  let found = false;
  const out = entries.map((e) => {
    const [name, ...opts] = e.split(':');
    const kept = opts.map((o) => (/^h\d/.test(o.trim()) ? ((found = true), size) : o));
    return [name, ...kept].join(':');
  });
  if (!found) out[0] += `:${size}`;
  return out.map((e) => e.replace(/,/g, '\\,')).join(',');
}

const ZOOM_KEY = 'vimanywhere.zoom';

interface StoredZoom {
  /** The size 'guifont' had (from the user's config) when they zoomed. */
  base: number;
  /** The size they zoomed to. */
  size: number;
}

/**
 * Keeps the zoom across reloads. Zooming writes a new size into 'guifont', and the zoomed size is
 * remembered together with the size it was zoomed from. When 'guifont' later arrives with that same
 * base size (the config set it again after a reload) the zoom is re-applied; any other size (the
 * config changed, or the user ran `:set guifont=…`) is used as-is. Reset goes back to the base.
 */
export class FontZoom {
  /** Current 'guifont' value and its parsed size (points). */
  private value = '';
  private size = DEFAULT_SIZE_PT;
  /** The last 'guifont' that didn't come from us, and its size. */
  private baseValue = '';
  private base = DEFAULT_SIZE_PT;
  /**
   * Values we wrote whose echo hasn't come back, so it isn't taken for a new base. More than one when
   * steps come faster than Neovim answers (a pinch, a fast wheel).
   */
  private readonly written: string[] = [];

  constructor(private readonly setGuifont: (value: string) => void) {}

  /** Neovim's 'guifont' changed (option_set). */
  update(value: string): void {
    const ours = this.written.indexOf(value);
    if (ours !== -1) {
      // Echoes come in order. value/size already say where the last step got to.
      this.written.splice(0, ours + 1);
      return;
    }
    this.written.length = 0;
    this.value = value;
    this.size = parseGuifont(value).size ?? DEFAULT_SIZE_PT;
    this.baseValue = value;
    this.base = this.size;
    const stored = loadZoom();
    if (stored && stored.base === this.base && stored.size !== this.size) this.write(stored.size);
  }

  /** Current font size in points. */
  get points(): number {
    return this.size;
  }

  /** Grow (steps > 0) or shrink by whole points. */
  step(steps: number): void {
    const from = this.size;
    let to = steps > 0 ? Math.floor(from) + steps : Math.ceil(from) + steps;
    // Stop at the config's size on the way past (it may be fractional): a pinch back lands on it.
    if ((from - this.base) * (to - this.base) < 0) to = this.base;
    const size = Math.min(MAX_PT, Math.max(MIN_PT, to));
    if (size === from) return;
    if (size === this.base) return this.reset(); // the config's own 'guifont' back
    this.write(size);
    prefSet(ZOOM_KEY, JSON.stringify({ base: this.base, size } satisfies StoredZoom));
  }

  /** Back to the config's 'guifont'. */
  reset(): void {
    prefRemove(ZOOM_KEY);
    if (this.value === this.baseValue) return;
    this.value = this.baseValue;
    this.written.push(this.baseValue);
    this.size = this.base;
    this.setGuifont(this.baseValue);
  }

  private write(size: number): void {
    const value = withSize(this.value, size);
    // Updated now, not on the echo, so quick repeated presses each take a step.
    this.value = value;
    this.written.push(value);
    this.size = size;
    this.setGuifont(value);
  }
}

function loadZoom(): StoredZoom | null {
  try {
    const z = JSON.parse(prefGet(ZOOM_KEY) ?? 'null');
    return typeof z?.base === 'number' && typeof z?.size === 'number' ? z : null;
  } catch {
    return null;
  }
}
