// Smooth scrolling for the single-grid renderer.
//
// Neovim scrolls a window with `grid_scroll` and then draws the rows it exposed, all before one
// `flush`. The renderer draws every frame into a back buffer; this module copies the rows that
// changed to the visible canvas and, for a scrolled region, slides the new content in from where
// the old content was. Neovim's state changes instantly: only pixels lag behind.
//
// Each animated region is described as a strip: new content plus the strip of old pixels it
// hasn't covered yet (kept off screen), stacked as they sit relative to each other. Pixels are only
// read from canvases that aren't on screen (the back buffer before it's repainted, and the strips).
// Two ways to show it, chosen per engine (`mode`), measured with a 3161x1786 canvas:
// - 'layer' (Chromium, others): the stack is drawn into a canvas on a layer (a clipped element over
//   the canvas) when Neovim changes the region, and moved with a CSS transform every frame. The
//   canvas under a layer is brought up to date once, when its animation ends. Copying pixels every
//   frame instead (the first implementation: several full-screen copies per frame) stuttered in
//   Chromium in a large window.
// - 'canvas' (Firefox): every frame draws the region's two pieces straight into the visible canvas.
//   Firefox drops many frames when a large canvas layer is both redrawn and moved (~40 frames over
//   25 ms per 120 scroll steps, against ~12 this way); Chromium-based Helium drops more this way.
//
// `grid_scroll` is also how Neovim inserts and deletes lines (`dd`, `o`), so a scroll is only
// animated when Neovim said that window's top line changed in the same redraw
// (`vimonline_scrolled`, sent from bootstrap.lua).

export interface CellRect {
  top: number;
  bot: number; // exclusive
  left: number;
  right: number; // exclusive
}

interface DevRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A clipped element over the canvas, and the canvas it slides. */
interface Layer {
  wrap: HTMLDivElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

interface Anim extends CellRect {
  key: string;
  /** The layer it slides on; none when it's drawn into the canvas (mode 'canvas'). */
  layer: Layer | null;
  /** The region in device pixels, when the animation started. */
  dev: DevRect;
  /** Where the new content starts in the stack (device px; in mode 'layer', its canvas). */
  newAt: number;
  /** The old pixels not covered by the new content: kept off screen, and where they sit in the stack. */
  strip: HTMLCanvasElement;
  stripAt: number;
  stripH: number;
  /** Mode 'layer': the layer's new content must be drawn in full at the next present (it moved, or is new). */
  full: boolean;
  /** Offset at start, CSS px: new content is drawn this far from its real place, then eases to 0. */
  from: number;
  offset: number;
  start: number;
}

/**
 * How much of the distance is left at time t (0–1): exponential ease-out, fastest at the start so
 * a retarget mid-scroll feels continuous, scaled so it reaches 0 exactly at t = 1. A plain
 * exp(-5t) still has 0.7% left then, which jumps (~9 px for a window-high slide) when it ends.
 */
const EASE_K = 5;
const EASE_END = Math.exp(-EASE_K);
const ease = (t: number) => (Math.exp(-EASE_K * t) - EASE_END) / (1 - EASE_END);

/** Sorted rows as runs of adjacent rows, [first, last + 1). */
const rowRuns = (rows: number[]): [number, number][] => {
  const runs: [number, number][] = [];
  for (const r of rows) {
    const last = runs[runs.length - 1];
    if (last && r <= last[1]) last[1] = Math.max(last[1], r + 1);
    else runs.push([r, r + 1]);
  }
  return runs;
};

const overlaps = (a: CellRect, b: CellRect) =>
  a.top < b.bot && b.top < a.bot && a.left < b.right && b.left < a.right;
/** A scroll of the window's text: starts at its top (or just below a winbar), not mid-window. */
const scrollsWindow = (win: CellRect, region: CellRect) =>
  region.top >= win.top && region.top <= win.top + 1 && region.bot <= win.bot &&
  region.left >= win.left && region.right <= win.right;

/** A canvas at least w x h (device px), off screen. */
const sized = (c: HTMLCanvasElement | undefined, w: number, h: number): HTMLCanvasElement => {
  c ??= document.createElement('canvas');
  if (c.width < w || c.height < h) {
    c.width = Math.max(c.width, w);
    c.height = Math.max(c.height, h);
  }
  return c;
};

export class SmoothScroll {
  /** Settle time in ms; 0 turns animation off. */
  duration = 0;
  /** How a slide is shown: a CSS-transformed layer, or drawn into the canvas each frame (Firefox). */
  mode: 'layer' | 'canvas' = typeof CSS !== 'undefined' && CSS.supports('-moz-appearance', 'none') ? 'canvas' : 'layer';
  private readonly view: CanvasRenderingContext2D;
  private anims = new Map<string, Anim>();
  /** Region scrolls since the last flush, summed per region (rows, + = content moves up). */
  private pending = new Map<string, CellRect & { rows: number }>();
  /** Windows whose top line changed since the last flush. */
  private hints: CellRect[] = [];
  private frame = 0;
  /** Holds the layers; over the canvas, same origin. */
  private host: HTMLDivElement | null = null;
  /** Layers and strip canvases not in use, kept so a new scroll doesn't allocate canvases. */
  private spare: Layer[] = [];
  private spareStrips: HTMLCanvasElement[] = [];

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
    for (const a of this.anims.values()) this.finish(a);
    this.anims.clear();
    this.pending.clear();
    this.hints = [];
  }

  /**
   * Start this flush's animations: called before the back buffer is repainted, while it still
   * holds what's on screen (the old pixels).
   */
  beforePaint(): void {
    const now = performance.now();
    // Animation frames don't run in a hidden page; just show the result.
    if (document.visibilityState === 'hidden') this.cancel();
    else for (const p of this.pending.values()) {
      if (p.rows && this.hints.some((h) => scrollsWindow(h, p))) this.begin(p, p.rows, now);
    }
    this.pending.clear();
    this.hints = [];
  }

  /**
   * Show the back buffer: called after each flush, once the back buffer is up to date. `rows` are
   * the rows repainted since the last call; only those are copied.
   */
  present(rows: Iterable<number>): void {
    const runs = rowRuns([...rows].sort((a, b) => a - b));
    this.copyRuns(runs);
    // Rows that changed in a running animation's region: its new content.
    for (const a of this.anims.values()) {
      if (!a.layer) {
        this.drawFrame(a);
        continue;
      }
      if (a.full) {
        this.drawNew(a, a.top, a.bot);
        a.full = false;
        continue;
      }
      for (const [r0, r1] of runs) {
        const top = Math.max(r0, a.top);
        const bot = Math.min(r1, a.bot);
        if (bot > top) this.drawNew(a, top, bot);
      }
    }
    if (this.anims.size && !this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  /**
   * Copy runs of rows from the back buffer to the visible canvas, except where an animation's
   * layer covers them: that region is copied once, when its animation ends (finish).
   */
  private copyRuns(runs: [number, number][]): void {
    const v = this.view;
    v.setTransform(1, 0, 0, 1, 0, 0);
    const W = this.back.width;
    const anims = [...this.anims.values()];
    for (const [r0, r1] of runs) {
      // Split the run where an animated region starts or ends, so each piece has one set of holes.
      const cuts = new Set([r0, r1]);
      for (const a of anims) {
        if (a.top > r0 && a.top < r1) cuts.add(a.top);
        if (a.bot > r0 && a.bot < r1) cuts.add(a.bot);
      }
      const edges = [...cuts].sort((a, b) => a - b);
      for (let i = 0; i + 1 < edges.length; i++) {
        const top = edges[i];
        const bot = edges[i + 1];
        const { y, h } = this.devRect({ top, bot, left: 0, right: 0 });
        const holes = anims
          .filter((a) => a.top <= top && a.bot >= bot)
          .map((a) => [a.dev.x, a.dev.x + a.dev.w] as const)
          .sort((a, b) => a[0] - b[0]);
        let x = 0;
        for (const [h0, h1] of [...holes, [W, W] as const]) {
          if (h0 > x) v.drawImage(this.back, x, y, h0 - x, h, x, y, h0 - x, h);
          x = Math.max(x, h1);
        }
      }
    }
  }

  private begin(rect: CellRect, rows: number, now: number): void {
    const { height, dpr, bg } = this.cell();
    const key = `${rect.top},${rect.bot},${rect.left},${rect.right}`;
    for (const a of this.anims.values()) {
      if (a.key !== key && overlaps(a, rect)) {
        this.finish(a);
        this.anims.delete(a.key);
      }
    }
    let prev = this.anims.get(key);
    const r = this.devRect(rect);
    if (prev && (prev.dev.w !== r.w || prev.dev.h !== r.h)) {
      this.finish(prev);
      this.anims.delete(key);
      prev = undefined;
    }
    const h = (rect.bot - rect.top) * height;
    // Continue from wherever the content is on screen now, so held keys glide instead of jerking.
    const from = Math.max(-h, Math.min(h, (prev?.offset ?? 0) + rows * height));
    const fromDev = Math.round(from * dpr);
    if (!fromDev) {
      if (prev) {
        this.finish(prev);
        this.anims.delete(key);
      }
      return;
    }

    // The stack: the new content and, where it sits relative to it (old = new - from), the
    // old picture. New content covers all of the old picture but a strip |from| high: only that
    // strip is kept, so a scroll step copies a few rows of old pixels, not the whole region.
    // Content moving up (from > 0): new content at [h, 2h), the strip just above it.
    // Moving down: new content at [0, h), the strip just below it.
    const newAt = fromDev > 0 ? r.h : 0;
    const stripH = Math.abs(fromDev);
    const stripAt = fromDev > 0 ? r.h - stripH : r.h;
    // Rows of the old picture that make the strip: its top rows when content moves up, else its bottom.
    const oldY = fromDev > 0 ? 0 : r.h - stripH;

    // The old picture is what the region shows right now. Without an animation that's the back
    // buffer (not yet repainted). With one, it's that animation's stack at its current offset: its
    // strip and its new content (also still in the back buffer), both read from off-screen copies.
    const strip = sized(this.spareStrips.pop(), r.w, r.h);
    const sc = strip.getContext('2d', { alpha: false });
    if (!sc) return;
    sc.setTransform(1, 0, 0, 1, 0, 0);
    if (prev) {
      // Stack row shown at the region's top, plus the strip's first row in the old picture.
      const top = prev.newAt - Math.round(prev.offset * dpr) + oldY;
      sc.fillStyle = bg;
      sc.fillRect(0, 0, r.w, stripH);
      // Each piece cropped to the rows that land in the strip: drawing a whole region mostly outside
      // the canvas still costs the whole region in some browsers.
      const piece = (src: CanvasImageSource, sx: number, sy: number, sh: number, at: number) => {
        const y0 = Math.max(0, at);
        const y1 = Math.min(stripH, at + sh);
        if (y1 > y0) sc.drawImage(src, sx, sy + y0 - at, r.w, y1 - y0, 0, y0, r.w, y1 - y0);
      };
      piece(prev.strip, 0, 0, prev.stripH, prev.stripAt - top);
      piece(this.back, r.x, r.y, r.h, prev.newAt - top);
      this.spareStrips.push(prev.strip);
    } else {
      sc.drawImage(this.back, r.x, r.y + oldY, r.w, stripH, 0, 0, r.w, stripH);
    }

    const anim: Anim = {
      ...rect, key, layer: null, dev: r, newAt, strip, stripAt, stripH,
      // Scrolled rows are all repainted, but if the new content moved in the layer, draw all of it.
      full: !prev || prev.newAt !== newAt,
      from, offset: from, start: now,
    };
    this.anims.set(key, anim);
    if (this.mode === 'canvas') return;
    const layer = prev?.layer ?? this.take();
    if (!layer) {
      this.anims.delete(key);
      this.spareStrips.push(strip);
      return;
    }
    anim.layer = layer;
    const lc = layer.canvas;
    if (lc.width !== r.w || lc.height !== r.h * 2) {
      lc.width = r.w;
      lc.height = r.h * 2;
    }
    const ctx = layer.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(strip, 0, 0, r.w, stripH, 0, stripAt, r.w, stripH);
    const wrap = layer.wrap;
    wrap.style.left = `${r.x / dpr}px`;
    wrap.style.top = `${r.y / dpr}px`;
    wrap.style.width = `${r.w / dpr}px`;
    wrap.style.height = `${r.h / dpr}px`;
    wrap.style.background = bg;
    lc.style.width = `${r.w / dpr}px`;
    lc.style.height = `${(r.h * 2) / dpr}px`;
    // Shown at the next present, once its new content is drawn.
    this.place(anim);
  }

  /**
   * Mode 'canvas': draw the region as it should look now, straight into the visible canvas: the
   * new content (back buffer) at its offset, and the old strip beside it, each cropped to the region.
   */
  private drawFrame(a: Anim): void {
    const { dpr } = this.cell();
    const r = a.dev;
    const v = this.view;
    v.setTransform(1, 0, 0, 1, 0, 0);
    // Layer row shown at the region's top.
    const top = a.newAt - Math.round(a.offset * dpr);
    const piece = (src: CanvasImageSource, sx: number, sy: number, sh: number, at: number) => {
      const y0 = Math.max(0, at);
      const y1 = Math.min(r.h, at + sh);
      if (y1 > y0) v.drawImage(src, sx, sy + y0 - at, r.w, y1 - y0, r.x, r.y + y0, r.w, y1 - y0);
    };
    piece(a.strip, 0, 0, a.stripH, a.stripAt - top);
    piece(this.back, r.x, r.y, r.h, a.newAt - top);
  }

  /** Draw rows [top, bot) of the region's current content (from the back buffer) into its layer. */
  private drawNew(a: Anim, top: number, bot: number): void {
    if (!a.layer) return;
    const { y, h } = this.devRect({ top, bot, left: 0, right: 0 });
    const r = a.dev;
    a.layer.ctx.drawImage(this.back, r.x, y, r.w, h, 0, a.newAt + y - r.y, r.w, h);
    a.layer.wrap.hidden = false;
  }

  /** End an animation: show its region's final content on the canvas and put its layer away. */
  private finish(a: Anim): void {
    const r = a.dev;
    this.view.setTransform(1, 0, 0, 1, 0, 0);
    this.view.drawImage(this.back, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    if (a.layer) {
      a.layer.wrap.hidden = true;
      this.spare.push(a.layer);
    }
    this.spareStrips.push(a.strip);
  }

  /** Move a layer so its new content sits `offset` from its real place. */
  private place(a: Anim): void {
    if (!a.layer) {
      this.drawFrame(a);
      return;
    }
    const { dpr } = this.cell();
    const y = (Math.round(a.offset * dpr) - a.newAt) / dpr;
    a.layer.canvas.style.transform = `translate3d(0, ${y}px, 0)`;
  }

  private take(): Layer | null {
    const spare = this.spare.pop();
    if (spare) return spare;
    const parent = this.canvas.parentElement;
    if (!parent) return null;
    if (!this.host) {
      // Same origin as the canvas, which sits at the editor's padding.
      this.host = document.createElement('div');
      Object.assign(this.host.style, {
        position: 'absolute',
        top: 'var(--editor-pad-top, 0)',
        left: 'var(--editor-pad-left, 6px)',
        width: '0',
        height: '0',
        pointerEvents: 'none',
      });
    }
    // Right above the canvas: under whatever else the editor draws over it (scrollbars, menus).
    if (this.host.previousElementSibling !== this.canvas) this.canvas.after(this.host);
    const wrap = document.createElement('div');
    wrap.hidden = true;
    Object.assign(wrap.style, { position: 'absolute', overflow: 'hidden', contain: 'strict' });
    const canvas = document.createElement('canvas');
    Object.assign(canvas.style, { position: 'absolute', top: '0', left: '0', display: 'block', willChange: 'transform' });
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return null;
    wrap.append(canvas);
    this.host.append(wrap);
    return { wrap, canvas, ctx };
  }

  private devRect(rect: CellRect): DevRect {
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

  private tick = (now: number): void => {
    this.frame = 0;
    const { dpr } = this.cell();
    for (const a of this.anims.values()) {
      const t = Math.min(1, (now - a.start) / this.duration);
      a.offset = a.from * ease(t);
      if (t >= 1 || Math.abs(a.offset * dpr) < 0.5) {
        this.finish(a);
        this.anims.delete(a.key);
      } else {
        this.place(a);
      }
    }
    if (this.anims.size) this.frame = requestAnimationFrame(this.tick);
  };
}
