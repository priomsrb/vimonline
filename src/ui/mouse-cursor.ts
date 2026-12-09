// Which mouse cursor a grid cell gets: resize arrows on window separators, an arrow over the parts of
// the screen that aren't text (tabline, winbars, statuslines, number/sign columns, float borders, the
// command line), the text cursor elsewhere. Neovim sends where the windows are after each redraw that
// changed them (`vimonline_mouse_layout`, bootstrap.lua), so hovering needs no round trip.

/** A split window: its box from the winbar down to its last text line. Rows/cols are 0-based cells. */
export interface LayoutWin {
  row: number;
  col: number;
  height: number;
  width: number;
  winbar: number;
  /** Columns before the text (number, sign and fold columns). */
  textoff: number;
}

/** A focusable float: its outer box, border included, and the border's width on each side. */
export interface LayoutFloat {
  row: number;
  col: number;
  height: number;
  width: number;
  top: number;
  left: number;
  bottom: number;
  right: number;
  textoff: number;
  zindex: number;
}

export interface MouseLayout {
  /** 'mouse' is set: clicks and drags reach Neovim. */
  mouse: boolean;
  /** Rows the tabline takes (0 or 1). */
  tabline: number;
  /** First row of the command line. */
  cmdrow: number;
  wins: LayoutWin[];
  floats: LayoutFloat[];
}

/** Text area of a window: the cell is text, and a link can only run from `left` to `right` (exclusive). */
export interface TextHit { kind: 'text'; left: number; right: number }
export type Hit = TextHit | { kind: 'default' | 'col-resize' | 'row-resize' };

const inBox = (row: number, col: number, b: { row: number; col: number; height: number; width: number }) =>
  row >= b.row && row < b.row + b.height && col >= b.col && col < b.col + b.width;

export function hitTest(layout: MouseLayout, row: number, col: number): Hit {
  let float: LayoutFloat | null = null;
  for (const f of layout.floats) {
    if (inBox(row, col, f) && (!float || f.zindex >= float.zindex)) float = f;
  }
  if (float) {
    const f = float;
    const left = f.col + f.left;
    const right = f.col + f.width - f.right;
    if (row < f.row + f.top || row >= f.row + f.height - f.bottom || col < left || col >= right) return { kind: 'default' };
    if (col < left + f.textoff) return { kind: 'default' };
    return { kind: 'text', left: left + f.textoff, right };
  }
  if (row < layout.tabline || row >= layout.cmdrow) return { kind: 'default' };
  for (const w of layout.wins) {
    if (!inBox(row, col, w)) continue;
    if (row < w.row + w.winbar || col < w.col + w.textoff) return { kind: 'default' };
    return { kind: 'text', left: w.col + w.textoff, right: w.col + w.width };
  }
  if (!layout.mouse) return { kind: 'default' };
  // Not in a window: a statusline or separator. Dragging one resizes the windows next to it.
  for (const w of layout.wins) {
    if (row === w.row + w.height && col >= w.col && col < w.col + w.width) return { kind: 'row-resize' };
  }
  for (const w of layout.wins) {
    // The separator runs down beside the window's statusline too.
    if (col === w.col + w.width && row >= w.row && row <= w.row + w.height) return { kind: 'col-resize' };
  }
  return { kind: 'default' };
}
