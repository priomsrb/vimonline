// Canvas renderer for Neovim's ext_linegrid UI protocol (single grid; no ext_multigrid).
// Redraw events update an in-memory grid; dirty rows are repainted into a back buffer on "flush",
// which SmoothScroll then copies (just those rows) to the visible canvas, animating scrolled regions.

import { SmoothScroll, type CellRect } from './smooth-scroll';
import type { EdgeColors } from './padding-frame';
import { SYMBOLS_FAMILY } from './symbols-font';

export interface HlAttr {
  foreground?: number;
  background?: number;
  special?: number;
  reverse?: boolean;
  italic?: boolean;
  bold?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  undercurl?: boolean;
  underdouble?: boolean;
  underdotted?: boolean;
  underdashed?: boolean;
  blend?: number;
  /** A link (OSC 8 or an extmark's `url`, e.g. markdown links). */
  url?: string;
}

export interface ModeInfo {
  name?: string;
  cursor_shape?: 'block' | 'horizontal' | 'vertical';
  cell_percentage?: number;
  attr_id?: number;
}

export interface FontSettings {
  family: string;
  size: number; // CSS px
  lineHeight: number; // multiple of size
  lineSpace?: number; // extra CSS px per line ('linespace')
}

export const DEFAULT_FONT: FontSettings = {
  // Nerd Font icons come from SYMBOLS_FAMILY (symbols-font.ts) unless an earlier font has them.
  family: `"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", "${SYMBOLS_FAMILY}", monospace`,
  size: 15,
  lineHeight: 1.25,
};

/** The screen as it was, to show on the next load until Neovim has drawn its own (see Editor). */
export interface ScreenSnapshot {
  cols: number;
  rows: number;
  /** Each row as grid_line cells: [text, hl, repeat]. */
  lines: [string, number, number][][];
  attrs: [number, HlAttr][];
  colors: [fg: number, bg: number, sp: number];
  cursor: [row: number, col: number];
  modeInfo: ModeInfo[];
  modeIdx: number;
}

/** Web addresses in text; trimLink drops what likely ends the sentence instead. */
const LINK = /\b(?:https?:\/\/|mailto:)[^\s<>"'`│]+/g;
function trimLink(s: string): string {
  for (;;) {
    const last = s[s.length - 1];
    if (/[.,;:!?*]/.test(last)) s = s.slice(0, -1);
    else if (last === ')' && s.split('(').length < s.split(')').length) s = s.slice(0, -1);
    else if ((last === ']' && !s.includes('[')) || (last === '}' && !s.includes('{'))) s = s.slice(0, -1);
    else return s;
  }
}

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');

/**
 * Image cells (src/nvim/image.lua): the character is U+100000 + row * 256 + col (which piece of the
 * picture), the highlight's group VimOnlineImage_<id>_<cols>_<rows> (which picture, and the box of
 * cells it fits in). Reading the group needs ext_hlstate.
 */
const IMAGE_BASE = 0x100000;
const IMAGE_LAST = IMAGE_BASE + 0xfefe;
const IMAGE_GROUP = /^VimOnlineImage_(\d+)_(\d+)_(\d+)$/;
interface ImageHl { id: number; cols: number; rows: number }
type ImageSource = CanvasImageSource & { width: number; height: number };

export class GridRenderer {
  readonly canvas: HTMLCanvasElement;
  /** Back buffer: always holds Neovim's current screen. */
  private readonly back = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;
  private readonly smooth: SmoothScroll;
  private font = DEFAULT_FONT;
  private dpr = 1;
  /** Cell size in CSS px. */
  cellWidth = 8;
  cellHeight = 18;
  private baseline = 14;
  private glyphAscent = 12;
  private glyphDescent = 3;

  cols = 0;
  rows = 0;
  private chars: string[] = [];
  private hls: Int32Array = new Int32Array(0);
  private dirty = new Set<number>();

  private defaultFg = 0xe0e2ea; // Neovim's defaults, until default_colors_set
  private defaultBg = 0x14161b;
  private defaultSp = 0xff0000;
  private readonly attrs = new Map<number, HlAttr>();
  /** Highlights that mark image cells, by attr id. */
  private readonly imageHls = new Map<number, ImageHl>();
  /** Decoded images by id, and each one scaled to the size it's drawn at. */
  private readonly images = new Map<number, ImageSource>();
  private readonly scaled = new Map<number, { key: string; canvas: HTMLCanvasElement }>();

  private cursorRow = 0;
  private cursorCol = 0;
  private lastCursorRow = 0;
  private modeInfo: ModeInfo[] = [];
  private modeIdx = 0;
  /** Neovim's current mode as `mode_change` names it ('normal', 'insert', 'visual', 'cmdline_insert', …). */
  mode = 'normal';
  private busy = false;
  focused = true;
  /** While held, the visible canvas keeps what it shows (a snapshot); the grid still updates. */
  private held = false;

  onTitle: (title: string) => void = () => {};
  onDefaultColors: (fg: string, bg: string) => void = () => {};
  /** A UI option changed ('guifont', 'linespace', …). */
  onOption: (name: string, value: unknown) => void = () => {};
  /** Called after each repaint (the edge cells may have changed colour). */
  onPainted: () => void = () => {};

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = this.back.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D canvas not supported');
    this.ctx = ctx;
    this.smooth = new SmoothScroll(canvas, this.back, () => ({
      width: this.cellWidth,
      height: this.cellHeight,
      dpr: this.dpr,
      bg: hex(this.defaultBg),
    }));
    this.measure();
    // Not shown until it has the grid's size (sizeVisible). Safari keeps compositing a canvas at
    // whatever it set up for its first paint: shown at the default 300x150 while Neovim starts (no
    // saved screen to restore), it stays blurry after it's resized, until it's re-displayed.
    canvas.style.display = 'none';
  }

  /** Smooth-scroll settle time in ms (0 = off). */
  setSmoothScroll(ms: number): void {
    this.smooth.duration = Math.max(0, ms);
    if (!ms) this.smooth.cancel();
  }

  /** Neovim says this window's top line changed (screen cells), so its scrolls may animate. */
  scrollHint(rect: CellRect): void {
    this.smooth.hint(rect);
  }

  setFont(font: FontSettings): void {
    this.font = font;
    this.measure();
    this.resizeCanvas();
    this.markAllDirty();
    this.paint();
  }

  /** A font in the list finished loading (the Nerd Font symbols): redraw with it. */
  fontsLoaded(): void {
    this.markAllDirty();
    this.paint();
  }

  /** Grid size that fits the given CSS pixel area. */
  fit(width: number, height: number): { cols: number; rows: number } {
    // Browser zoom changes devicePixelRatio, and the cell height is snapped to device pixels.
    // The canvas has to be reallocated at the new ratio too: the grid size may not change, and then
    // nothing else would, leaving a canvas drawn at one ratio and sized for the other.
    if ((window.devicePixelRatio || 1) !== this.dpr) {
      this.measure();
      this.resizeCanvas();
      this.markAllDirty();
      this.paint();
    }
    return {
      cols: Math.max(10, Math.floor(width / this.cellWidth)),
      rows: Math.max(3, Math.floor(height / this.cellHeight)),
    };
  }

  /** Grid cell under a CSS-pixel point relative to the canvas. */
  cellAt(x: number, y: number): { row: number; col: number } {
    return {
      row: Math.min(this.rows - 1, Math.max(0, Math.floor(y / this.cellHeight))),
      col: Math.min(this.cols - 1, Math.max(0, Math.floor(x / this.cellWidth))),
    };
  }

  /** Device pixel ratio the grid is drawn at. */
  get pixelRatio(): number {
    return this.dpr;
  }

  /** Background colours of the outermost cells (for painting the padding around the grid). */
  edgeColors(): EdgeColors {
    const bg = (r: number, c: number) => this.colors(this.hls[r * this.cols + c]).bg;
    const left: number[] = [];
    const right: number[] = [];
    const top: number[] = [];
    for (let r = 0; r < this.rows; r++) {
      left.push(bg(r, 0));
      right.push(bg(r, this.cols - 1));
    }
    if (this.rows) {
      for (let c = 0; c < this.cols; c++) top.push(bg(0, c));
    }
    return { left, right, top, bottom: this.defaultBg };
  }

  /** CSS-pixel position of the cursor cell, relative to the canvas. */
  cursorPosition(): { x: number; y: number } {
    return { x: this.cursorCol * this.cellWidth, y: this.cursorRow * this.cellHeight };
  }

  setFocused(f: boolean): void {
    this.focused = f;
    this.dirty.add(this.cursorRow);
    this.paint();
  }

  /** Apply one "redraw" notification (a batch of [event, ...argTuples]). */
  redraw(batches: unknown[]): void {
    for (const batch of batches as [string, ...unknown[][]][]) {
      const [name, ...calls] = batch;
      for (const args of calls) this.event(name, args);
    }
  }

  private event(name: string, a: unknown[]): void {
    switch (name) {
      case 'grid_resize': this.resize(a[1] as number, a[2] as number); break;
      case 'default_colors_set': {
        const [fg, bg, sp] = a as number[];
        if (fg >= 0) this.defaultFg = fg;
        if (bg >= 0) this.defaultBg = bg;
        if (sp >= 0) this.defaultSp = sp;
        if (!this.held) this.onDefaultColors(hex(this.defaultFg), hex(this.defaultBg));
        this.smooth.cancel();
        this.markAllDirty();
        break;
      }
      case 'hl_attr_define': this.defineHl(a[0] as number, a[1] as HlAttr, a[3]); break;
      case 'grid_line': this.line(a[1] as number, a[2] as number, a[3] as unknown[][]); break;
      case 'grid_clear':
        this.chars.fill(' ');
        this.hls.fill(0);
        this.smooth.cancel();
        this.markAllDirty();
        break;
      case 'grid_cursor_goto':
        this.dirty.add(this.cursorRow);
        this.cursorRow = a[1] as number;
        this.cursorCol = a[2] as number;
        this.dirty.add(this.cursorRow);
        break;
      case 'grid_scroll': this.scroll(...(a.slice(1, 6) as [number, number, number, number, number])); break;
      case 'mode_info_set': this.modeInfo = a[1] as ModeInfo[]; break;
      case 'mode_change':
        this.mode = a[0] as string;
        this.modeIdx = a[1] as number;
        this.dirty.add(this.cursorRow);
        break;
      case 'busy_start': this.busy = true; this.dirty.add(this.cursorRow); break;
      case 'busy_stop': this.busy = false; this.dirty.add(this.cursorRow); break;
      case 'set_title': this.onTitle(a[0] as string); break;
      case 'option_set': this.onOption(a[0] as string, a[1]); break;
      case 'flush': this.paint(); break;
    }
  }

  private defineHl(id: number, attr: HlAttr, info: unknown): void {
    this.attrs.set(id, attr);
    this.imageHls.delete(id);
    if (!Array.isArray(info)) return;
    for (const item of info as { hi_name?: string }[]) {
      const m = item?.hi_name && IMAGE_GROUP.exec(item.hi_name);
      if (m) {
        this.imageHls.set(id, { id: +m[1], cols: +m[2], rows: +m[3] });
        return;
      }
    }
  }

  /** Show image `id` in its cells (null: forget it). */
  setImage(id: number, source: ImageSource | null): void {
    const old = this.images.get(id);
    if (old && 'close' in old && typeof old.close === 'function') old.close();
    this.scaled.delete(id);
    if (source) this.images.set(id, source);
    else this.images.delete(id);
    this.markAllDirty();
    this.paint();
  }

  /** The image piece at cell index i, if it is one. */
  private imageCell(i: number): { hl: ImageHl; row: number; col: number } | null {
    const hl = this.imageHls.get(this.hls[i]);
    if (!hl) return null;
    const cp = this.chars[i].codePointAt(0) ?? 0;
    if (cp < IMAGE_BASE || cp > IMAGE_LAST) return null;
    const off = cp - IMAGE_BASE;
    return { hl, row: off >> 8, col: off & 0xff };
  }

  /** Is cell (row, col) a piece of a picture? */
  isImageAt(row: number, col: number): boolean {
    return row < this.rows && col < this.cols && !!this.imageCell(row * this.cols + col);
  }

  /**
   * The link at cell (row, col): a highlight's `url`, or a web address written out in the row's text
   * between columns `left` and `right` (exclusive; the window's text area).
   */
  linkAt(row: number, col: number, left: number, right: number): string | null {
    if (row >= this.rows || col >= this.cols) return null;
    const base = row * this.cols;
    const url = this.attrs.get(this.hls[base + col])?.url;
    if (url) return url;
    // The row's text, and which column each character starts in (wide characters take two cells).
    let text = '';
    const colOf: number[] = [];
    for (let c = Math.max(0, left); c < Math.min(right, this.cols); c++) {
      const ch = this.chars[base + c];
      for (let i = 0; i < ch.length; i++) colOf.push(c);
      text += ch;
    }
    for (const m of text.matchAll(LINK)) {
      const href = trimLink(m[0]);
      const start = colOf[m.index];
      const end = colOf[m.index + href.length - 1];
      if (col >= start && col <= end) return href;
    }
    return null;
  }

  /** The current screen, small enough for localStorage (cells in runs, only the highlights used). */
  snapshot(): ScreenSnapshot {
    const used = new Set<number>();
    const lines: [string, number, number][][] = [];
    for (let r = 0; r < this.rows; r++) {
      const cells: [string, number, number][] = [];
      for (let c = 0; c < this.cols; c++) {
        const i = r * this.cols + c;
        // Image cells: the next load has no images until Neovim sends them again.
        const ch = this.imageCell(i) ? ' ' : this.chars[i];
        const last = cells[cells.length - 1];
        if (last && last[0] === ch && last[1] === this.hls[i]) last[2]++;
        else cells.push([ch, this.hls[i], 1]);
        used.add(this.hls[i]);
      }
      lines.push(cells);
    }
    for (const m of this.modeInfo) if (m.attr_id) used.add(m.attr_id);
    return {
      cols: this.cols,
      rows: this.rows,
      lines,
      attrs: [...used].flatMap((id) => (this.attrs.has(id) ? [[id, this.attrs.get(id)!] as [number, HlAttr]] : [])),
      colors: [this.defaultFg, this.defaultBg, this.defaultSp],
      cursor: [this.cursorRow, this.cursorCol],
      modeInfo: this.modeInfo,
      modeIdx: this.modeIdx,
    };
  }

  /** Show a snapshot at `cols` x `rows` (cropped or padded if the window changed size since). */
  restore(s: ScreenSnapshot, cols: number, rows: number): void {
    [this.defaultFg, this.defaultBg, this.defaultSp] = s.colors;
    for (const [id, attr] of s.attrs) this.attrs.set(id, attr);
    this.modeInfo = s.modeInfo;
    this.modeIdx = s.modeIdx;
    this.resize(cols, rows);
    s.lines.forEach((cells, row) => this.line(row, 0, cells));
    this.cursorRow = Math.min(s.cursor[0], rows - 1);
    this.cursorCol = Math.min(s.cursor[1], cols - 1);
    this.onDefaultColors(hex(this.defaultFg), hex(this.defaultBg));
    this.paint();
  }

  /** Keep showing what's on screen while Neovim draws its first screens off-screen. */
  hold(): void {
    this.held = true;
  }

  get holding(): boolean {
    return this.held;
  }

  /** Show Neovim's screen again (see hold). */
  release(): void {
    if (!this.held) return;
    this.held = false;
    this.sizeVisible();
    this.onDefaultColors(hex(this.defaultFg), hex(this.defaultBg));
    this.smooth.cancel();
    this.markAllDirty();
    this.paint();
  }

  private resize(cols: number, rows: number): void {
    const chars = new Array<string>(cols * rows).fill(' ');
    const hls = new Int32Array(cols * rows);
    for (let r = 0; r < Math.min(rows, this.rows); r++) {
      for (let c = 0; c < Math.min(cols, this.cols); c++) {
        chars[r * cols + c] = this.chars[r * this.cols + c];
        hls[r * cols + c] = this.hls[r * this.cols + c];
      }
    }
    this.cols = cols;
    this.rows = rows;
    this.chars = chars;
    this.hls = hls;
    this.cursorRow = Math.min(this.cursorRow, rows - 1);
    this.cursorCol = Math.min(this.cursorCol, cols - 1);
    this.resizeCanvas();
    this.markAllDirty();
  }

  private line(row: number, colStart: number, cells: unknown[][]): void {
    if (row >= this.rows) return;
    let col = colStart;
    let hl = 0;
    const base = row * this.cols;
    for (const cell of cells) {
      const text = cell[0] as string;
      if (cell.length > 1) hl = cell[1] as number;
      const repeat = cell.length > 2 ? (cell[2] as number) : 1;
      for (let i = 0; i < repeat && col < this.cols; i++, col++) {
        this.chars[base + col] = text;
        this.hls[base + col] = hl;
      }
    }
    this.dirty.add(row);
  }

  private scroll(top: number, bot: number, left: number, right: number, rows: number): void {
    // Move region [top, bot) x [left, right) up by `rows` (down if negative).
    const copyRow = (from: number, to: number) => {
      for (let c = left; c < right; c++) {
        this.chars[to * this.cols + c] = this.chars[from * this.cols + c];
        this.hls[to * this.cols + c] = this.hls[from * this.cols + c];
      }
    };
    if (rows > 0) {
      for (let r = top; r < bot - rows; r++) copyRow(r + rows, r);
    } else {
      for (let r = bot - 1; r >= top - rows; r--) copyRow(r + rows, r);
    }
    for (let r = top; r < bot; r++) this.dirty.add(r);
    this.smooth.scrolled({ top, bot, left, right }, rows);
  }

  private markAllDirty(): void {
    for (let r = 0; r < this.rows; r++) this.dirty.add(r);
  }

  private measure(): void {
    this.dpr = window.devicePixelRatio || 1;
    this.ctx.font = this.fontString(false, false);
    const m = this.ctx.measureText('M');
    this.cellWidth = m.width;
    // A whole number of device pixels, so row edges never fall mid-pixel. Otherwise, at
    // fractional zoom (125%, 150%…), the pixel two rows share gets antialiased against
    // whatever was under it and shows as a thin dark line between text lines.
    this.cellHeight = Math.ceil((this.font.size * this.font.lineHeight + (this.font.lineSpace ?? 0)) * this.dpr) / this.dpr;
    const ascent = m.fontBoundingBoxAscent ?? this.font.size * 0.8;
    const descent = m.fontBoundingBoxDescent ?? this.font.size * 0.2;
    this.glyphAscent = ascent;
    this.glyphDescent = descent;
    this.baseline = Math.round((this.cellHeight - (ascent + descent)) / 2 + ascent);
  }

  private resizeCanvas(): void {
    if ((window.devicePixelRatio || 1) !== this.dpr) this.measure();
    const w = Math.ceil(this.cols * this.cellWidth * this.dpr);
    const h = Math.ceil(this.rows * this.cellHeight * this.dpr);
    // Setting a canvas's size clears it, even to the same size: only when it changes.
    if (this.back.width !== w || this.back.height !== h) {
      this.back.width = w;
      this.back.height = h;
    }
    if (!this.held) this.sizeVisible();
    this.smooth.cancel();
  }

  /** Give the visible canvas the back buffer's size. */
  private sizeVisible(): void {
    this.canvas.style.width = `${this.cols * this.cellWidth}px`;
    this.canvas.style.height = `${this.rows * this.cellHeight}px`;
    if (this.canvas.width !== this.back.width || this.canvas.height !== this.back.height) {
      this.canvas.width = this.back.width;
      this.canvas.height = this.back.height;
    }
    if (this.back.width && this.back.height) this.canvas.style.display = '';
  }

  private fontString(bold: boolean, italic: boolean): string {
    return `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${this.font.size}px ${this.font.family}`;
  }

  private colors(hlId: number): { fg: number; bg: number; sp: number; attr: HlAttr } {
    const attr = this.attrs.get(hlId) ?? {};
    let fg = attr.foreground ?? this.defaultFg;
    let bg = attr.background ?? this.defaultBg;
    if (attr.reverse) [fg, bg] = [bg, fg];
    return { fg, bg, sp: attr.special ?? this.defaultSp, attr };
  }

  /** Repaint dirty rows and the cursor. */
  paint(): void {
    if (!this.rows || this.held) return;
    this.dirty.add(this.lastCursorRow);
    this.dirty.add(this.cursorRow);
    // Before repainting: new slides take their old pixels from the back buffer as it is now.
    this.smooth.beforePaint();
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.textBaseline = 'alphabetic';
    const painted: number[] = [];
    for (const row of this.dirty) {
      if (row >= 0 && row < this.rows) {
        this.paintRow(row);
        painted.push(row);
      }
    }
    this.dirty.clear();
    this.paintCursor();
    this.lastCursorRow = this.cursorRow;
    this.smooth.present(painted);
    this.onPainted();
  }

  private paintRow(row: number): void {
    const ctx = this.ctx;
    const y = row * this.cellHeight;
    const base = row * this.cols;
    // Backgrounds, in runs of equal highlight.
    for (let c = 0; c < this.cols;) {
      const hl = this.hls[base + c];
      let end = c + 1;
      while (end < this.cols && this.hls[base + end] === hl) end++;
      ctx.fillStyle = hex(this.colors(hl).bg);
      // Overlap by a pixel fraction to avoid seams at fractional cell widths.
      ctx.fillRect(c * this.cellWidth, y, (end - c) * this.cellWidth + 0.5, this.cellHeight);
      c = end;
    }
    // Text and decorations.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y, this.cols * this.cellWidth, this.cellHeight);
    ctx.clip();
    for (let c = 0; c < this.cols;) {
      const hl = this.hls[base + c];
      let end = c + 1;
      while (end < this.cols && this.hls[base + end] === hl) end++;
      if (this.imageHls.has(hl)) this.paintImageRun(row, c, end);
      else this.paintRun(row, c, end, hl);
      c = end;
    }
    ctx.restore();
  }

  /** Image cells [start, end) of a row: each piece of its picture (nothing until it's decoded). */
  private paintImageRun(row: number, start: number, end: number): void {
    const ctx = this.ctx;
    const y = row * this.cellHeight;
    for (let c = start; c < end;) {
      const cell = this.imageCell(row * this.cols + c);
      if (!cell) { c++; continue; }
      // Cells that continue the same picture's row are drawn together.
      let stop = c + 1;
      while (stop < end) {
        const next = this.imageCell(row * this.cols + stop);
        if (!next || next.hl.id !== cell.hl.id || next.row !== cell.row || next.col !== cell.col + (stop - c)) break;
        stop++;
      }
      const scaled = this.scaledImage(cell.hl);
      if (scaled) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(c * this.cellWidth, y, (stop - c) * this.cellWidth, this.cellHeight);
        ctx.clip();
        const x0 = (c - cell.col) * this.cellWidth;
        const y0 = y - cell.row * this.cellHeight;
        ctx.drawImage(scaled.canvas, x0, y0, scaled.width, scaled.height);
        ctx.restore();
      }
      c = stop;
    }
  }

  /** Image `hl.id` fitted into its box of cells (never enlarged), scaled once per size. */
  private scaledImage(hl: ImageHl): { canvas: HTMLCanvasElement; width: number; height: number } | null {
    const img = this.images.get(hl.id);
    if (!img || !img.width || !img.height) return null;
    const scale = Math.min(1, (hl.cols * this.cellWidth) / img.width, (hl.rows * this.cellHeight) / img.height);
    const width = img.width * scale;
    const height = img.height * scale;
    const pw = Math.max(1, Math.round(width * this.dpr));
    const ph = Math.max(1, Math.round(height * this.dpr));
    const key = `${pw}x${ph}`;
    let entry = this.scaled.get(hl.id);
    if (entry?.key !== key) {
      const canvas = document.createElement('canvas');
      canvas.width = pw;
      canvas.height = ph;
      const c = canvas.getContext('2d')!;
      c.imageSmoothingQuality = 'high';
      c.drawImage(img, 0, 0, pw, ph);
      entry = { key, canvas };
      this.scaled.set(hl.id, entry);
    }
    return { canvas: entry.canvas, width: pw / this.dpr, height: ph / this.dpr };
  }

  private paintRun(row: number, start: number, end: number, hl: number): void {
    const ctx = this.ctx;
    const { fg, sp, attr } = this.colors(hl);
    const y = row * this.cellHeight;
    const base = row * this.cols;
    ctx.font = this.fontString(!!attr.bold, !!attr.italic);
    ctx.fillStyle = hex(fg);
    // ASCII runs are drawn as one string; anything else per cell so wide/odd glyphs stay on the grid.
    let text = '';
    let textStart = start;
    const flush = (upTo: number) => {
      if (text.trim()) ctx.fillText(text, textStart * this.cellWidth, y + this.baseline);
      text = '';
      textStart = upTo;
    };
    for (let c = start; c < end; c++) {
      const ch = this.chars[base + c];
      if (ch.length === 1 && ch.charCodeAt(0) < 0x7f) {
        if (!text) textStart = c;
        text += ch;
      } else {
        flush(c + 1);
        if (ch) this.paintGlyph(ch, c * this.cellWidth, y);
      }
    }
    flush(end);

    const x0 = start * this.cellWidth;
    const w = (end - start) * this.cellWidth;
    const under = y + this.baseline + 2;
    if (attr.strikethrough) {
      ctx.fillStyle = hex(fg);
      ctx.fillRect(x0, y + Math.round(this.cellHeight / 2), w, 1);
    }
    if (attr.underline || attr.underdouble || attr.underdotted || attr.underdashed) {
      ctx.fillStyle = hex(attr.special !== undefined ? sp : fg);
      ctx.fillRect(x0, under, w, 1);
      if (attr.underdouble) ctx.fillRect(x0, under + 2, w, 1);
    }
    if (attr.undercurl) {
      ctx.strokeStyle = hex(sp);
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0; x < x0 + w; x += 4) {
        ctx.moveTo(x, under + 1);
        ctx.quadraticCurveTo(x + 1, under - 1, x + 2, under + 1);
        ctx.quadraticCurveTo(x + 3, under + 3, x + 4, under + 1);
      }
      ctx.stroke();
    }
  }

  /**
   * Draw one non-ASCII glyph at a cell. Box-drawing and block characters are stretched
   * vertically to the full cell height so split lines and borders join up between rows.
   */
  private paintGlyph(ch: string, x: number, y: number): void {
    const ctx = this.ctx;
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xe0b0 && code <= 0xe0bf && ch.length === 1) {
      this.paintPowerline(code, x, y);
      return;
    }
    if (code >= 0x2500 && code <= 0x259f) {
      const glyphHeight = this.glyphAscent + this.glyphDescent;
      const scale = this.cellHeight / glyphHeight;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(1, scale);
      ctx.fillText(ch, 0, this.glyphAscent);
      ctx.restore();
      return;
    }
    ctx.fillText(ch, x, y + this.baseline);
  }

  /**
   * Powerline separators (U+E0B0–E0BF: arrows, half circles, slants), drawn as shapes that fill
   * the cell exactly, as terminals do. From a font they fill only the em box, which leaves a gap
   * above and below in a taller cell (line height, 'linespace') and breaks status lines.
   */
  private paintPowerline(code: number, x: number, y: number): void {
    const ctx = this.ctx;
    const w = this.cellWidth;
    const h = this.cellHeight;
    const r = x + w;
    const b = y + h;
    const mid = y + h / 2;
    ctx.save();
    ctx.beginPath();
    // Solid shapes reach a hair past the cell so no background shows through at its edges.
    const e = 0.5;
    switch (code) {
      case 0xe0b0: ctx.moveTo(x - e, y - e); ctx.lineTo(r, mid); ctx.lineTo(x - e, b + e); break; //
      case 0xe0b2: ctx.moveTo(r + e, y - e); ctx.lineTo(x, mid); ctx.lineTo(r + e, b + e); break; //
      case 0xe0b4: ctx.moveTo(x - e, y - e); ctx.ellipse(x - e, mid, w + e, h / 2 + e, 0, -Math.PI / 2, Math.PI / 2); break; //
      case 0xe0b6: ctx.moveTo(r + e, b + e); ctx.ellipse(r + e, mid, w + e, h / 2 + e, 0, Math.PI / 2, Math.PI * 1.5); break; //
      case 0xe0b8: ctx.moveTo(x - e, y - e); ctx.lineTo(r + e, b + e); ctx.lineTo(x - e, b + e); break; //  ◣
      case 0xe0ba: ctx.moveTo(r + e, y - e); ctx.lineTo(r + e, b + e); ctx.lineTo(x - e, b + e); break; //  ◢
      case 0xe0bc: ctx.moveTo(x - e, y - e); ctx.lineTo(r + e, y - e); ctx.lineTo(x - e, b + e); break; //  ◤
      case 0xe0be: ctx.moveTo(x - e, y - e); ctx.lineTo(r + e, y - e); ctx.lineTo(r + e, b + e); break; //  ◥
      default: {
        // Thin versions: the same outlines, stroked.
        ctx.lineWidth = Math.max(1, Math.round(w / 8));
        ctx.strokeStyle = ctx.fillStyle;
        switch (code) {
          case 0xe0b1: ctx.moveTo(x, y); ctx.lineTo(r, mid); ctx.lineTo(x, b); break;
          case 0xe0b3: ctx.moveTo(r, y); ctx.lineTo(x, mid); ctx.lineTo(r, b); break;
          case 0xe0b5: ctx.ellipse(x, mid, w - ctx.lineWidth / 2, h / 2, 0, -Math.PI / 2, Math.PI / 2); break;
          case 0xe0b7: ctx.ellipse(r, mid, w - ctx.lineWidth / 2, h / 2, 0, Math.PI / 2, Math.PI * 1.5); break;
          case 0xe0b9: case 0xe0bf: ctx.moveTo(x, y); ctx.lineTo(r, b); break;
          case 0xe0bb: case 0xe0bd: ctx.moveTo(x, b); ctx.lineTo(r, y); break;
        }
        ctx.stroke();
        ctx.restore();
        return;
      }
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  private paintCursor(): void {
    if (this.busy || this.cursorRow >= this.rows || this.cursorCol >= this.cols) return;
    const ctx = this.ctx;
    const info = this.modeInfo[this.modeIdx] ?? {};
    const idx = this.cursorRow * this.cols + this.cursorCol;
    if (this.imageCell(idx)) return; // it would hide a piece of the picture
    const cellHl = this.hls[idx];
    const cell = this.colors(cellHl);
    const cursorAttr = info.attr_id ? this.attrs.get(info.attr_id) : undefined;
    // Default cursor: swap the cell's colours.
    let cursorBg = cell.fg;
    let cursorFg = cell.bg;
    if (cursorAttr && cursorAttr.background !== undefined) {
      cursorBg = cursorAttr.reverse ? (cursorAttr.foreground ?? cell.fg) : cursorAttr.background;
      cursorFg = cursorAttr.reverse ? cursorAttr.background : (cursorAttr.foreground ?? cell.bg);
    }
    const x = this.cursorCol * this.cellWidth;
    const y = this.cursorRow * this.cellHeight;
    const wide = this.cursorCol + 1 < this.cols && this.chars[idx + 1] === '';
    const w = this.cellWidth * (wide ? 2 : 1);
    const pct = (info.cell_percentage || 100) / 100;
    ctx.fillStyle = hex(cursorBg);
    if (!this.focused) {
      ctx.strokeStyle = hex(cursorBg);
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, this.cellHeight - 1);
      return;
    }
    if (info.cursor_shape === 'vertical') {
      ctx.fillRect(x, y, Math.max(1, Math.round(this.cellWidth * pct)), this.cellHeight);
    } else if (info.cursor_shape === 'horizontal') {
      const h = Math.max(1, Math.round(this.cellHeight * pct));
      ctx.fillRect(x, y + this.cellHeight - h, w, h);
    } else {
      ctx.fillRect(x, y, w, this.cellHeight);
      const ch = this.chars[idx];
      if (ch && ch !== ' ') {
        ctx.font = this.fontString(!!cell.attr.bold, !!cell.attr.italic);
        ctx.fillStyle = hex(cursorFg);
        if (ch.length === 1 && ch.charCodeAt(0) < 0x7f) ctx.fillText(ch, x, y + this.baseline);
        else this.paintGlyph(ch, x, y);
      }
    }
  }
}
