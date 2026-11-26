// Smooth scrolling for the single-grid renderer.
//
// Neovim scrolls a window with `grid_scroll` and then draws the rows it exposed, all before one
// `flush`. The renderer draws every frame into a back buffer; this module copies it to the visible
// canvas and, for a scrolled region, slides the new content in from where the old content was.
// Neovim's state changes instantly: only pixels lag behind.
//
// `grid_scroll` is also how Neovim inserts and deletes lines (`dd`, `o`), so a scroll is only
// animated when Neovim said that window's top line changed in the same redraw
// (`vimanywhere_scrolled`, sent from bootstrap.lua).

export interface CellRect {
  top: number;
  bot: number; // exclusive
  left: number;
  right: number; // exclusive
}

interface Anim extends CellRect {
  key: string;
  /** What was on screen when this animation (re)started. */
  snap: HTMLCanvasElement;
  /** Offset at start, CSS px: new content is drawn this far from its real place, then eases to 0. */
  from: number;
  offset: number;
  start: number;
}

const overlaps = (a: CellRect, b: CellRect) =>
  a.top < b.bot && b.top < a.bot && a.left < b.right && b.left < a.right;
/** A scroll of the window's text: starts at its top (or just below a winbar), not mid-window. */
const scrollsWindow = (win: CellRect, region: CellRect) =>
  region.top >= win.top && region.top <= win.top + 1 && region.bot <= win.bot &&
  region.left >= win.left && region.right <= win.right;

export class SmoothScroll {
  /** Settle time in ms; 0 turns animation off. */
  duration = 0;
  private readonly view: CanvasRenderingContext2D;
  private anims = new Map<string, Anim>();
  /** Region scrolls since the last flush, summed per region (rows, + = content moves up). */
  private pending = new Map<string, CellRect & { rows: number }>();
  /** Windows whose top line changed since the last flush. */
  private hints: CellRect[] = [];
  private frame = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly back: HTMLCanvasElement,
    private readonly cell: () => { width: number; height: number; dpr: number; bg: string },
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D canvas not supported');
    this.view = ctx;
  }

  /** A window (screen cells) scrolled; its `grid_scroll`s in this redraw may animate. */
  hint(rect: CellRect): void {
    this.hints.push(rect);
  }

  /** Record a `grid_scroll` (already applied to the grid). */
  scrolled(rect: CellRect, rows: number): void {
    if (!this.duration) return;
    const key = `${rect.top},${rect.bot},${rect.left},${rect.right}`;
    const p = this.pending.get(key);
    if (p) p.rows += rows;
    else this.pending.set(key, { ...rect, rows });
  }

  /** Drop all animation state (resize, full redraw, colour change). */
  cancel(): void {
    this.anims.clear();
    this.pending.clear();
    this.hints = [];
  }

  /** Show the back buffer: called after each flush, once the back buffer is up to date. */
  present(): void {
    const now = performance.now();
    // Animation frames don't run in a hidden page; just show the result.
    if (document.visibilityState === 'hidden') this.anims.clear();
    else for (const p of this.pending.values()) {
      if (p.rows && this.hints.some((h) => scrollsWindow(h, p))) this.begin(p, p.rows, now);
    }
    this.pending.clear();
    this.hints = [];
    this.draw();
  }

  private begin(rect: CellRect, rows: number, now: number): void {
    const { height } = this.cell();
    const key = `${rect.top},${rect.bot},${rect.left},${rect.right}`;
    for (const a of this.anims.values()) if (a.key !== key && overlaps(a, rect)) this.anims.delete(a.key);
    const prev = this.anims.get(key);
    const h = (rect.bot - rect.top) * height;
    // Continue from wherever the content is on screen now, so held keys glide instead of jerking.
    const from = Math.max(-h, Math.min(h, (prev?.offset ?? 0) + rows * height));
    const snap = prev?.snap ?? document.createElement('canvas');
    const r = this.devRect(rect);
    snap.width = r.w;
    snap.height = r.h;
    snap.getContext('2d')?.drawImage(this.canvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    this.anims.set(key, { ...rect, key, snap, from, offset: from, start: now });
  }

  private devRect(rect: CellRect): { x: number; y: number; w: number; h: number } {
    const { width, height, dpr } = this.cell();
    const x = Math.round(rect.left * width * dpr);
    const y = Math.round(rect.top * height * dpr);
    return {
      x,
      y,
      w: Math.max(1, Math.round(rect.right * width * dpr) - x),
      h: Math.max(1, Math.round(rect.bot * height * dpr) - y),
    };
  }

  private draw(): void {
    const v = this.view;
    v.setTransform(1, 0, 0, 1, 0, 0);
    v.drawImage(this.back, 0, 0);
    if (!this.anims.size) return;
    const { dpr, bg } = this.cell();
    for (const a of this.anims.values()) {
      const r = this.devRect(a);
      const off = Math.round(a.offset * dpr);
      const from = Math.round(a.from * dpr);
      v.save();
      v.beginPath();
      v.rect(r.x, r.y, r.w, r.h);
      v.clip();
      v.fillStyle = bg;
      v.fillRect(r.x, r.y, r.w, r.h);
      // Old pixels fill the part the shifted new content hasn't reached yet.
      v.drawImage(a.snap, r.x, r.y + off - from);
      v.drawImage(this.back, r.x, r.y, r.w, r.h, r.x, r.y + off, r.w, r.h);
      v.restore();
    }
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number): void => {
    this.frame = 0;
    const { dpr } = this.cell();
    for (const a of this.anims.values()) {
      const t = (now - a.start) / this.duration;
      // Exponential ease-out: fastest at the start, so a retarget mid-scroll feels continuous.
      a.offset = a.from * Math.exp(-5 * t);
      if (t >= 1 || Math.abs(a.offset * dpr) < 0.5) this.anims.delete(a.key);
    }
    this.draw();
  };
}
