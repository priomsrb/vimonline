// Overlay scrollbars, one per window, drawn over the window's last column. Neovim reports each
// window's text area and visible lines (`vimanywhere_scrollbars`, bootstrap.lua) after a redraw.
// They fade in when the window scrolls or the pointer is over them and fade out when idle.
// Dragging the thumb sets the window's top line; clicking the track pages up or down.

/** One window, as bootstrap.lua sends it. Rows/cols are grid cells; top/bot/lines are buffer lines (1-based). */
export interface WinScroll {
  win: number;
  row: number;
  col: number;
  height: number;
  width: number;
  top: number;
  bot: number;
  lines: number;
}

export interface ScrollbarHost {
  /** Make `top` the window's first line. */
  scrollTo(win: number, top: number): void;
  /** Page down (1) or up (-1). */
  page(win: number, dir: 1 | -1): void;
  /** A wheel event over a scrollbar, to scroll as if it were over the grid. */
  wheel(e: WheelEvent): void;
  /** Give keyboard focus back to the editor. */
  focus(): void;
}

/** Track width in CSS px (the hit area); the thumb is drawn narrower inside it. */
const TRACK_WIDTH = 10;
const MIN_THUMB = 20;
/** How long a bar stays after the last scroll or hover (ms). */
const HIDE_AFTER = 1000;

interface Bar {
  info: WinScroll;
  track: HTMLDivElement;
  thumb: HTMLDivElement;
  /** Thumb geometry from the last layout, CSS px within the track. */
  thumbTop: number;
  thumbHeight: number;
  hideTimer?: number;
  hovered: boolean;
  drag?: { pointerId: number; startY: number; startTop: number; sent: number };
}

export class Scrollbars {
  readonly layer = document.createElement('div');
  private readonly bars = new Map<number, Bar>();
  private cellWidth = 8;
  private cellHeight = 18;

  constructor(private readonly host: ScrollbarHost) {
    this.layer.className = 'editor-scrollbars';
  }

  /** Cell size changed (font, zoom). */
  setCellSize(width: number, height: number): void {
    if (width === this.cellWidth && height === this.cellHeight) return;
    this.cellWidth = width;
    this.cellHeight = height;
    for (const bar of this.bars.values()) this.layout(bar);
  }

  /** Thumb slide time, matched to smooth scrolling (0 = jump). */
  setTransition(ms: number): void {
    this.layer.style.setProperty('--scrollbar-transition', `${ms}ms`);
  }

  update(wins: WinScroll[]): void {
    const seen = new Set<number>();
    for (const info of wins) {
      seen.add(info.win);
      let bar = this.bars.get(info.win);
      if (!bar) {
        bar = this.create(info);
        this.bars.set(info.win, bar);
        this.layout(bar);
        continue;
      }
      const old = bar.info;
      bar.info = info;
      if (old.top !== info.top || old.bot !== info.bot || old.lines !== info.lines) this.reveal(bar);
      this.layout(bar);
    }
    for (const [win, bar] of this.bars) {
      if (seen.has(win)) continue;
      clearTimeout(bar.hideTimer);
      bar.track.remove();
      this.bars.delete(win);
    }
  }

  private create(info: WinScroll): Bar {
    const track = document.createElement('div');
    track.className = 'editor-scrollbar';
    const thumb = document.createElement('div');
    thumb.className = 'editor-scrollbar-thumb';
    track.append(thumb);
    this.layer.append(track);
    const bar: Bar = { info, track, thumb, thumbTop: 0, thumbHeight: 0, hovered: false };

    track.addEventListener('pointerenter', () => {
      bar.hovered = true;
      this.reveal(bar);
    });
    track.addEventListener('pointerleave', () => {
      bar.hovered = false;
      this.reveal(bar);
    });
    // Keep focus in the editor's textarea.
    track.addEventListener('mousedown', (e) => e.preventDefault());
    track.addEventListener('contextmenu', (e) => e.preventDefault());
    track.addEventListener('wheel', (e) => this.host.wheel(e), { passive: false });

    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.host.focus();
      const y = e.clientY - track.getBoundingClientRect().top;
      if (e.target === thumb) {
        thumb.setPointerCapture(e.pointerId);
        bar.drag = { pointerId: e.pointerId, startY: e.clientY, startTop: bar.thumbTop, sent: bar.info.top };
        track.classList.add('dragging');
      } else {
        this.host.page(bar.info.win, y < bar.thumbTop ? -1 : 1);
      }
      this.reveal(bar);
    });
    thumb.addEventListener('pointermove', (e) => {
      const d = bar.drag;
      if (!d || d.pointerId !== e.pointerId) return;
      const room = this.trackHeight(bar) - bar.thumbHeight;
      const t = Math.max(0, Math.min(room, d.startTop + e.clientY - d.startY));
      this.placeThumb(bar, t, bar.thumbHeight);
      const top = this.topAt(bar, t, room);
      if (top !== d.sent) {
        d.sent = top;
        this.host.scrollTo(bar.info.win, top);
      }
    });
    const endDrag = (e: PointerEvent) => {
      if (bar.drag?.pointerId !== e.pointerId) return;
      bar.drag = undefined;
      track.classList.remove('dragging');
      this.layout(bar);
      this.reveal(bar);
    };
    thumb.addEventListener('pointerup', endDrag);
    thumb.addEventListener('pointercancel', endDrag);
    return bar;
  }

  private trackHeight(bar: Bar): number {
    return bar.info.height * this.cellHeight;
  }

  /** Lines that fit on screen (at least one, even when a wrapped line fills the window). */
  private visible(info: WinScroll): number {
    return Math.max(1, info.bot - info.top + 1);
  }

  /** The top line for a thumb at `t` px, with `room` px of travel. */
  private topAt(bar: Bar, t: number, room: number): number {
    const scrollable = Math.max(0, bar.info.lines - this.visible(bar.info));
    return 1 + (room > 0 ? Math.round((t / room) * scrollable) : 0);
  }

  private layout(bar: Bar): void {
    const { info, track } = bar;
    // Nothing to scroll: the whole buffer is on screen.
    const all = info.top <= 1 && info.bot >= info.lines;
    track.hidden = all || info.height <= 0;
    if (track.hidden) return;
    const h = this.trackHeight(bar);
    track.style.left = `${(info.col + info.width) * this.cellWidth - TRACK_WIDTH}px`;
    track.style.top = `${info.row * this.cellHeight}px`;
    track.style.width = `${TRACK_WIDTH}px`;
    track.style.height = `${h}px`;
    if (bar.drag) return; // the pointer owns the thumb until it lets go

    const visible = this.visible(info);
    const thumbHeight = Math.min(h, Math.max(MIN_THUMB, (visible / Math.max(1, info.lines)) * h));
    const room = h - thumbHeight;
    const scrollable = info.lines - visible;
    const frac = scrollable > 0 ? Math.min(1, (info.top - 1) / scrollable) : info.top > 1 ? 1 : 0;
    this.placeThumb(bar, frac * room, thumbHeight);
  }

  private placeThumb(bar: Bar, top: number, height: number): void {
    bar.thumbTop = top;
    bar.thumbHeight = height;
    bar.thumb.style.transform = `translateY(${top}px)`;
    bar.thumb.style.height = `${height}px`;
  }

  /** Show the bar, and hide it again once it's idle (not hovered or dragged). */
  private reveal(bar: Bar): void {
    bar.track.classList.add('visible');
    clearTimeout(bar.hideTimer);
    bar.hideTimer = window.setTimeout(() => {
      if (bar.hovered || bar.drag) return;
      bar.track.classList.remove('visible');
    }, HIDE_AFTER);
  }
}
