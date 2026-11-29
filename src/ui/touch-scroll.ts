// Touch on the grid: one finger dragging scrolls the window under it (1:1, then momentum after a flick);
// a tap is a left click. Mouse and pen keep going through the mouse handlers in editor.ts.

/** Movement (CSS px) before a touch counts as a drag rather than a tap. */
const TAP_SLOP = 8;
/** Momentum: velocity kept per 16 ms frame, and the speed (px/ms) where it stops. */
const FRICTION = 0.95;
const MIN_SPEED = 0.03;
/** Only the last part of a drag decides the fling speed. */
const VELOCITY_WINDOW_MS = 100;

export interface Cell {
  row: number;
  col: number;
}

export interface TouchScrollHost {
  cellAt(x: number, y: number): Cell;
  cellWidth(): number;
  cellHeight(): number;
  /** A tap: click there (and focus, so the on-screen keyboard opens). */
  tap(cell: Cell): void;
  /** Scroll the window at `cell` by whole lines (down > 0) and columns (right > 0). */
  scroll(cell: Cell, lines: number, cols: number): Promise<unknown>;
}

export class TouchScroll {
  private pointer = -1;
  private start = { x: 0, y: 0 };
  private last = { x: 0, y: 0 };
  private axis: 'x' | 'y' | null = null;
  private cell: Cell = { row: 0, col: 0 };
  /** Pixels dragged but not sent yet (only whole lines/columns go to Neovim). */
  private pending = { x: 0, y: 0 };
  private samples: { t: number; x: number; y: number }[] = [];
  private sending = false;
  private momentum = 0;

  constructor(private readonly el: HTMLElement, private readonly host: TouchScrollHost) {
    el.addEventListener('pointerdown', (e) => this.down(e));
    el.addEventListener('pointermove', (e) => this.move(e));
    el.addEventListener('pointerup', (e) => this.up(e, false));
    el.addEventListener('pointercancel', (e) => this.up(e, true));
  }

  private local(e: PointerEvent): { x: number; y: number } {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private down(e: PointerEvent): void {
    if (e.pointerType !== 'touch') return;
    // No compatibility mouse events: the tap is handled on pointerup.
    e.preventDefault();
    if (this.pointer !== -1) return; // a second finger: ignored
    this.stopMomentum();
    this.pointer = e.pointerId; // touch pointers are captured implicitly: moves keep coming here
    this.start = this.last = this.local(e);
    this.cell = this.host.cellAt(this.start.x, this.start.y);
    this.axis = null;
    this.pending = { x: 0, y: 0 };
    this.samples = [{ t: e.timeStamp, ...this.start }];
  }

  private move(e: PointerEvent): void {
    if (e.pointerId !== this.pointer) return;
    const p = this.local(e);
    if (!this.axis) {
      const dx = p.x - this.start.x;
      const dy = p.y - this.start.y;
      if (Math.hypot(dx, dy) < TAP_SLOP) return;
      this.axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
    }
    // Finger up = content up = scroll down.
    this.drag(this.last.x - p.x, this.last.y - p.y);
    this.last = p;
    this.samples.push({ t: e.timeStamp, ...p });
    while (this.samples.length > 2 && e.timeStamp - this.samples[0].t > VELOCITY_WINDOW_MS) this.samples.shift();
  }

  private up(e: PointerEvent, cancelled: boolean): void {
    if (e.pointerId !== this.pointer) return;
    this.pointer = -1;
    if (!this.axis) {
      if (!cancelled) this.host.tap(this.cell);
      return;
    }
    const first = this.samples[0];
    const dt = e.timeStamp - first.t;
    if (cancelled || dt <= 0 || e.timeStamp - this.samples[this.samples.length - 1].t > VELOCITY_WINDOW_MS) return;
    const p = this.local(e);
    const v = this.axis === 'y' ? (first.y - p.y) / dt : (first.x - p.x) / dt;
    this.fling(v);
  }

  /** Add dragged pixels along the locked axis; whole lines/columns are sent. */
  private drag(dx: number, dy: number): void {
    if (this.axis === 'y') this.pending.y += dy;
    else this.pending.x += dx;
    this.flush();
  }

  /** One request at a time: drags faster than Neovim answers are added up, not queued. */
  private flush(): void {
    if (this.sending) return;
    const lines = Math.trunc(this.pending.y / this.host.cellHeight());
    const cols = Math.trunc(this.pending.x / this.host.cellWidth());
    if (!lines && !cols) return;
    this.pending.y -= lines * this.host.cellHeight();
    this.pending.x -= cols * this.host.cellWidth();
    this.sending = true;
    this.host
      .scroll(this.cell, lines, cols)
      .catch((err) => console.warn('touch scroll', err))
      .finally(() => {
        this.sending = false;
        this.flush();
      });
  }

  private fling(v: number): void {
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(now - last, 50);
      last = now;
      v *= Math.pow(FRICTION, dt / 16);
      if (Math.abs(v) < MIN_SPEED) {
        this.momentum = 0;
        return;
      }
      this.drag(v * dt, v * dt);
      this.momentum = requestAnimationFrame(step);
    };
    if (Math.abs(v) >= MIN_SPEED * 4) this.momentum = requestAnimationFrame(step);
  }

  private stopMomentum(): void {
    cancelAnimationFrame(this.momentum);
    this.momentum = 0;
    this.pending = { x: 0, y: 0 };
  }
}
