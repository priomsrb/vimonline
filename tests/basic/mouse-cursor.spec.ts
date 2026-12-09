import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, lua, openEditor } from '../helpers';

/** The canvas's CSS cursor after moving the mouse to the middle of screen cell (row, col). */
async function cursorAt(page: Page, row: number, col: number, linkKey = false): Promise<string> {
  return page.evaluate(([row, col, linkKey]) => {
    type Renderer = { canvas: HTMLCanvasElement; cellWidth: number; cellHeight: number };
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    const box = r.canvas.getBoundingClientRect();
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    r.canvas.dispatchEvent(new MouseEvent('mousemove', {
      clientX: box.left + (col + 0.5) * r.cellWidth,
      clientY: box.top + (row + 0.5) * r.cellHeight,
      metaKey: linkKey && mac,
      ctrlKey: linkKey && !mac,
      bubbles: true,
    }));
    return r.canvas.style.cursor || 'text';
  }, [row, col, linkKey] as const);
}

test('the mouse cursor follows separators, columns and links', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openEditor(page);
  // Left: two windows with line numbers (4 columns); right: one window. A float with a border on top.
  const layout = await lua<{ split: number; vsep: number; float: [number, number] }>(page, `
    vim.cmd('enew | setlocal number')
    vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'see https://example.com/a_(b). ok' })
    vim.cmd('vsplit | split')
    local b = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_lines(b, 0, -1, false, { 'float' })
    vim.api.nvim_open_win(b, false, { relative = 'editor', row = 3, col = 60, width = 10, height = 2, border = 'single' })
    vim.cmd('redraw')
    local top = vim.fn.getwininfo(vim.fn.win_getid(1))[1]
    return { split = top.height, vsep = top.width, float = { 3, 60 } }
  `);
  await expect.poll(() => cursorAt(page, 0, layout.vsep)).toBe('col-resize');
  expect(await cursorAt(page, layout.split, 5)).toBe('row-resize'); // statusline of the top-left window
  expect(await cursorAt(page, 0, 1)).toBe('default'); // number column
  expect(await cursorAt(page, 0, 6)).toBe('text');
  expect(await cursorAt(page, layout.float[0], layout.float[1] + 3)).toBe('default'); // float border
  expect(await cursorAt(page, layout.float[0] + 1, layout.float[1] + 2)).toBe('text');

  // The link "https://example.com/a_(b)" starts at column 4 + 4; the hand shows only with Cmd/Ctrl.
  expect(await cursorAt(page, 0, 12)).toBe('text');
  expect(await cursorAt(page, 0, 12, true)).toBe('pointer');
  expect(await cursorAt(page, 0, 4 + 29, true)).toBe('text'); // ". ok" isn't part of it

  // Cmd/Ctrl+click opens it in a new tab and doesn't move Neovim's cursor.
  const opened = await page.evaluate(() => {
    type Renderer = { canvas: HTMLCanvasElement; cellWidth: number; cellHeight: number };
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    const box = r.canvas.getBoundingClientRect();
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    let url: string | undefined;
    const open = window.open;
    window.open = ((u: string) => ((url = u), null)) as typeof window.open;
    const init = { clientX: box.left + 12.5 * r.cellWidth, clientY: box.top + 0.5 * r.cellHeight, metaKey: mac, ctrlKey: !mac, bubbles: true };
    r.canvas.dispatchEvent(new MouseEvent('mousedown', init));
    window.dispatchEvent(new MouseEvent('mouseup', init));
    window.open = open;
    return url;
  });
  expect(opened).toBe('https://example.com/a_(b)');
  expect(await lua(page, "return vim.fn.col('.')")).toBe(1);

  // Without 'mouse' the separators can't be dragged; the setting turns everything off.
  await lua(page, "vim.o.mouse = ''");
  await expect.poll(() => cursorAt(page, 0, layout.vsep)).toBe('default');
  await lua(page, "vim.o.mouse = 'nvi'; vim.g.vimonline_mouse_cursors = 0");
  await expect.poll(() => cursorAt(page, 0, layout.vsep)).toBe('text');
  expect(await cursorAt(page, 0, 12, true)).toBe('text');
  expect(errors).toEqual([]);
});
