// Canvas renderer for Neovim's ext_linegrid UI protocol (single grid; no ext_multigrid).
// Redraw events update an in-memory grid; dirty rows are repainted into a back buffer on "flush",
// which SmoothScroll then copies to the visible canvas (animating scrolled regions).

import { SmoothScroll, type CellRect } from './smooth-scroll';
import type { EdgeColors } from './padding-frame';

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
}

interface ModeInfo {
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
  family: '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace',
  size: 15,
  lineHeight: 1.25,
};

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');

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

  private defaultFg = 0xd4d4d4;
  private defaultBg = 0x1e1e1e;
  private defaultSp = 0xff0000;
  private readonly attrs = new Map<number, HlAttr>();

  private cursorRow = 0;
  private cursorCol = 0;
  private lastCursorRow = 0;
  private modeInfo: ModeInfo[] = [];
  private modeIdx = 0;
  private busy = false;
  focused = true;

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
    const bottom: number[] = [];
    for (let r = 0; r < this.rows; r++) {
      left.push(bg(r, 0));
      right.push(bg(r, this.cols - 1));
    }
    if (this.rows) {
      for (let c = 0; c < this.cols; c++) {
        top.push(bg(0, c));
        bottom.push(bg(this.rows - 1, c));
      }
    }
    return { left, right, top, bottom };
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
        this.onDefaultColors(hex(this.defaultFg), hex(this.defaultBg));
        this.smooth.cancel();
        this.markAllDirty();
        break;
      }
      case 'hl_attr_define': this.attrs.set(a[0] as number, a[1] as HlAttr); break;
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
      case 'mode_change': this.modeIdx = a[1] as number; this.dirty.add(this.cursorRow); break;
      case 'busy_start': this.busy = true; this.dirty.add(this.cursorRow); break;
      case 'busy_stop': this.busy = false; this.dirty.add(this.cursorRow); break;
      case 'set_title': this.onTitle(a[0] as string); break;
      case 'option_set': this.onOption(a[0] as string, a[1]); break;
      case 'flush': this.paint(); break;
    }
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
    const w = this.cols * this.cellWidth;
    const h = this.rows * this.cellHeight;
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.canvas.width = this.back.width = Math.ceil(w * this.dpr);
    this.canvas.height = this.back.height = Math.ceil(h * this.dpr);
    this.smooth.cancel();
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
    if (!this.rows) return;
    this.dirty.add(this.lastCursorRow);
    this.dirty.add(this.cursorRow);
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.textBaseline = 'alphabetic';
    for (const row of this.dirty) if (row >= 0 && row < this.rows) this.paintRow(row);
    this.dirty.clear();
    this.paintCursor();
    this.lastCursorRow = this.cursorRow;
    this.smooth.present();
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
      this.paintRun(row, c, end, hl);
      c = end;
    }
    ctx.restore();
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

  private paintCursor(): void {
    if (this.busy || this.cursorRow >= this.rows || this.cursorCol >= this.cols) return;
    const ctx = this.ctx;
    const info = this.modeInfo[this.modeIdx] ?? {};
    const idx = this.cursorRow * this.cols + this.cursorCol;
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
        ctx.fillText(ch, x, y + this.baseline);
      }
    }
  }
}
