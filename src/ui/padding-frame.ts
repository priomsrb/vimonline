// Paints the padding around the grid (and the leftover pixels when the window isn't a whole number
// of cells) in the background colour of the nearest edge cell, so a statusline, cursorline or a
// split's colour runs out to the window edge. Below the last row it uses the Normal background
// instead. It's a canvas behind the grid canvas that fills the root.

/** Background colours of the grid's outer cells. */
export interface EdgeColors {
  left: number[]; // per row, column 0
  right: number[]; // per row, last column
  top: number[]; // per column, row 0
  /**
   * The Normal background, for below the last row. That row is usually the statusline or
   * cmdline, and stretching it down into the leftover pixels looks odd.
   */
  bottom: number;
}

export interface FrameLayout {
  /** Root size, CSS px. */
  width: number;
  height: number;
  /** Grid position and cell size, CSS px. */
  left: number;
  top: number;
  cellWidth: number;
  cellHeight: number;
  dpr: number;
}

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');

export class PaddingFrame {
  readonly canvas = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;
  private key = '';
  private enabled = true;

  constructor() {
    this.canvas.className = 'editor-frame';
    const ctx = this.canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('2D canvas not supported');
    this.ctx = ctx;
  }

  /** Off: the padding shows the root's (Normal) background instead. */
  setEnabled(on: boolean): void {
    this.enabled = on;
    this.canvas.hidden = !on;
    this.key = '';
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Repaint if the edge colours or layout changed since last time. */
  update(edges: EdgeColors, l: FrameLayout): void {
    if (!this.enabled) return;
    const key = `${l.width},${l.height},${l.left},${l.top},${l.cellWidth},${l.cellHeight},${l.dpr}|${edges.left}|${edges.right}|${edges.top}|${edges.bottom}`;
    if (key === this.key) return;
    this.key = key;

    // Work in whole device pixels so neighbouring strips never leave a seam.
    const px = (v: number) => Math.round(v * l.dpr);
    const W = px(l.width);
    const H = px(l.height);
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W;
      this.canvas.height = H;
      this.canvas.style.width = `${l.width}px`;
      this.canvas.style.height = `${l.height}px`;
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const rows = edges.left.length;
    const cols = edges.top.length;
    if (!rows || !cols) return;

    const gridLeft = px(l.left);
    const gridTop = px(l.top);
    const gridRight = px(l.left + cols * l.cellWidth);
    const gridBottom = px(l.top + rows * l.cellHeight);
    // Strips reach one device pixel under the grid canvas, which covers them, so no gap shows.
    const rowEdge = (r: number) => (r <= 0 ? 0 : r >= rows ? H : px(l.top + r * l.cellHeight));
    const colEdge = (c: number) => (c <= 0 ? gridLeft : c >= cols ? gridRight : px(l.left + c * l.cellWidth));

    // Runs of equal colour, so long stretches are one rectangle.
    const runs = (colors: number[], fill: (from: number, to: number, color: number) => void) => {
      for (let i = 0; i < colors.length;) {
        let j = i + 1;
        while (j < colors.length && colors[j] === colors[i]) j++;
        fill(i, j, colors[i]);
        i = j;
      }
    };
    // Left and right columns of padding, corners included (the first/last row runs to the top/bottom).
    runs(edges.left, (a, b, c) => {
      ctx.fillStyle = hex(c);
      ctx.fillRect(0, rowEdge(a), gridLeft + 1, rowEdge(b) - rowEdge(a));
    });
    runs(edges.right, (a, b, c) => {
      ctx.fillStyle = hex(c);
      ctx.fillRect(gridRight - 1, rowEdge(a), W - gridRight + 1, rowEdge(b) - rowEdge(a));
    });
    // Top and bottom, between the side strips.
    runs(edges.top, (a, b, c) => {
      ctx.fillStyle = hex(c);
      ctx.fillRect(colEdge(a), 0, colEdge(b) - colEdge(a), gridTop + 1);
    });
    // Bottom: the full width (over the side strips' corners) in the Normal background.
    if (H > gridBottom) {
      ctx.fillStyle = hex(edges.bottom);
      ctx.fillRect(0, gridBottom, W, H - gridBottom);
    }
  }
}
