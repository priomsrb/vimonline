// Touch on the grid (mouse and pen keep going through the mouse handlers in editor.ts):
// - tap: left click (and focus, so the on-screen keyboard opens)
// - drag: scroll the window under the finger, 1:1, then momentum after a flick
// - long press, then drag: select, like dragging with the mouse (visual mode); without a drag, the word
// - long press on the selection: the Copy / Cut / Paste menu
// - pinch: change the font size

/** Movement (CSS px) before a touch counts as a drag rather than a tap or a long press. */
const TAP_SLOP = 8;
/** Held this long without moving: a long press. */
const LONG_PRESS_MS = 450;
/** Momentum: velocity kept per 16 ms frame, and the speed (px/ms) where it stops. */
const FRICTION = 0.95;
const MIN_SPEED = 0.03;
/** Only the last part of a drag decides the fling speed. */
const VELOCITY_WINDOW_MS = 100;

export interface Cell {
  row: number;
  col: number;
}

export interface TouchHost {
  cellAt(x: number, y: number): Cell;
  cellWidth(): number;
  cellHeight(): number;
  /** A tap: click there (and focus, so the on-screen keyboard opens). */
  tap(cell: Cell): void;
  /** Scroll the window at `cell` by whole lines (down > 0) and columns (right > 0). */
  scroll(cell: Cell, lines: number, cols: number): Promise<unknown>;
  /**
   * Long-press selection: the left button pressed, dragged and released, as with a mouse. 'word': released
   * where it was pressed, without dragging: select the word there.
   */
  select(action: 'press' | 'drag' | 'release' | 'word', cell: Cell, client: Point): void;
  /** Is `cell` inside the selection? Then a long press opens the menu instead of selecting. */
  inSelection(cell: Cell): Promise<boolean>;
  /** Open the selection menu near `client` (viewport px). */
  menu(client: Point): void;
  /** Pinch: `scale` is the fingers' distance now over their distance when the pinch started. */
  pinchStart(): void;
  pinch(scale: number): void;
}

export type Point = { x: number; y: number };
/**
 * pending: one finger down, not yet a tap, drag or long press. deciding: a long press, waiting to hear
 * whether it's on the selection. done: nothing happens until every finger is up (a pinch ended with a
 * finger still down, or the menu opened).
 */
type State = 'idle' | 'pending' | 'deciding' | 'scroll' | 'select' | 'pinch' | 'done';

export class TouchGestures {
  private state: State = 'idle';
  /** Fingers down, by pointer id. */
  private readonly points = new Map<number, Point>();
  private start: Point = { x: 0, y: 0 };
  private last: Point = { x: 0, y: 0 };
  private axis: 'x' | 'y' = 'y';
  private cell: Cell = { row: 0, col: 0 };
  /** Where the finger is, in viewport px (for the menu). */
  private client: Point = { x: 0, y: 0 };
  private lastCell = '';
  private longPress = 0;
  /** Pixels dragged but not sent yet (only whole lines/columns go to Neovim). */
  private pending = { x: 0, y: 0 };
  private samples: { t: number; x: number; y: number }[] = [];
  private sending = false;
  private momentum = 0;
  private pinchFrom = 1;

  constructor(private readonly el: HTMLElement, private readonly host: TouchHost) {
    el.addEventListener('pointerdown', (e) => this.down(e));
    el.addEventListener('pointermove', (e) => this.move(e));
    el.addEventListener('pointerup', (e) => this.up(e, false));
    el.addEventListener('pointercancel', (e) => this.up(e, true));
  }

  private local(e: PointerEvent): Point {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private down(e: PointerEvent): void {
    if (e.pointerType !== 'touch') return;
    // No compatibility mouse events: taps are handled on pointerup.
    // Touch pointers are captured implicitly: their moves keep coming here.
    e.preventDefault();
    const p = this.local(e);
    this.points.set(e.pointerId, p);
    this.client = { x: e.clientX, y: e.clientY };
    if (this.points.size === 1) {
      this.stopMomentum();
      this.state = 'pending';
      this.start = this.last = p;
      this.cell = this.host.cellAt(p.x, p.y);
      this.pending = { x: 0, y: 0 };
      this.samples = [{ t: e.timeStamp, ...p }];
      this.longPress = window.setTimeout(() => this.longPressed(), LONG_PRESS_MS);
    } else if (this.points.size === 2 && (this.state === 'pending' || this.state === 'scroll')) {
      clearTimeout(this.longPress);
      this.stopMomentum();
      this.state = 'pinch';
      this.pinchFrom = this.spread();
      this.host.pinchStart();
    }
  }

  private move(e: PointerEvent): void {
    if (!this.points.has(e.pointerId)) return;
    const p = this.local(e);
    this.points.set(e.pointerId, p);
    this.client = { x: e.clientX, y: e.clientY };
    switch (this.state) {
      case 'pending': {
        const dx = p.x - this.start.x;
        const dy = p.y - this.start.y;
        if (Math.hypot(dx, dy) < TAP_SLOP) return;
        clearTimeout(this.longPress);
        this.state = 'scroll';
        this.axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
        this.scrollMove(e, p);
        break;
      }
      case 'scroll':
        this.scrollMove(e, p);
        break;
      case 'select': {
        const cell = this.host.cellAt(p.x, p.y);
        const key = `${cell.row},${cell.col}`;
        if (key === this.lastCell) return;
        this.lastCell = key;
        this.host.select('drag', cell, this.client);
        break;
      }
      case 'pinch':
        if (this.pinchFrom > 0) this.host.pinch(this.spread() / this.pinchFrom);
        break;
    }
  }

  private up(e: PointerEvent, cancelled: boolean): void {
    if (!this.points.has(e.pointerId)) return;
    const p = this.local(e);
    this.points.delete(e.pointerId);
    const state = this.state;
    this.state = this.points.size ? 'done' : 'idle';
    clearTimeout(this.longPress);
    switch (state) {
      case 'pending':
        if (!cancelled) this.host.tap(this.cell);
        break;
      case 'select': {
        const cell = this.host.cellAt(p.x, p.y);
        const moved = this.lastCell !== `${this.cell.row},${this.cell.col}`;
        this.host.select(moved ? 'release' : 'word', cell, { x: e.clientX, y: e.clientY });
        break;
      }
      case 'scroll': {
        const first = this.samples[0];
        const dt = e.timeStamp - first.t;
        const stale = e.timeStamp - this.samples[this.samples.length - 1].t > VELOCITY_WINDOW_MS;
        if (cancelled || dt <= 0 || stale) break;
        this.fling(this.axis === 'y' ? (first.y - p.y) / dt : (first.x - p.x) / dt);
        break;
      }
    }
  }

  /** Held still: the menu if it's on the selection, otherwise start selecting. */
  private longPressed(): void {
    if (this.state !== 'pending') return;
    this.state = 'deciding';
    const cell = this.cell;
    this.host
      .inSelection(cell)
      .catch(() => false)
      .then((inside) => {
        if (inside) {
          // Even if the finger has been lifted meanwhile: it was a long press.
          if (this.state === 'deciding' || this.state === 'idle') {
            if (this.state === 'deciding') this.state = 'done';
            navigator.vibrate?.(15);
            this.host.menu(this.client);
          }
          return;
        }
        if (this.state !== 'deciding') return; // lifted: a long press on nothing does nothing
        this.state = 'select';
        this.lastCell = `${cell.row},${cell.col}`;
        navigator.vibrate?.(15);
        this.host.select('press', cell, this.client);
      });
  }

  /** Distance between the first two fingers. */
  private spread(): number {
    const [a, b] = [...this.points.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }

  private scrollMove(e: PointerEvent, p: Point): void {
    // Finger up = content up = scroll down.
    this.drag(this.last.x - p.x, this.last.y - p.y);
    this.last = p;
    this.samples.push({ t: e.timeStamp, ...p });
    while (this.samples.length > 2 && e.timeStamp - this.samples[0].t > VELOCITY_WINDOW_MS) this.samples.shift();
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
