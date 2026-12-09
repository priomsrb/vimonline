import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, ex, lua, openEditor, tryLua } from '../helpers';

/** Write a solid-colour PNG (made by the browser) to `path` in Neovim's filesystem. */
async function writePng(page: Page, path: string, width: number, height: number, color: string): Promise<void> {
  const base64 = await page.evaluate(async ([width, height, color]) => {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }, [width, height, color] as const);
  await lua(page, "local f = assert(io.open(vim.fn.expand(...), 'wb')) f:write(vim.base64.decode(select(2, ...))) f:close()", [path, base64]);
}

/** RGB of the visible canvas at the middle of screen cell (row, col). */
async function pixelAt(page: Page, row: number, col: number): Promise<number[]> {
  return page.evaluate(([row, col]) => {
    type Renderer = { canvas: HTMLCanvasElement; cellWidth: number; cellHeight: number; pixelRatio: number };
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    const canvas = r.canvas;
    const x = Math.round((col + 0.5) * r.cellWidth * r.pixelRatio);
    const y = Math.round((row + 0.5) * r.cellHeight * r.pixelRatio);
    return [...canvas.getContext('2d')!.getImageData(x, y, 1, 1).data.slice(0, 3)];
  }, [row, col] as const);
}

test('image files open as a picture, fitted to the window and covered by floats', async ({ page }) => {
  const pageErrors = collectPageErrors(page);
  await openEditor(page);
  await writePng(page, '~/red.png', 4000, 100, '#ff0000');
  await ex(page, 'edit ~/red.png');
  await expect.poll(() => tryLua<number>(page, 'return vim.fn.strchars(vim.fn.getline(1))')).toBeGreaterThan(0);

  // Wider than the window: shrunk to fit its width, one placeholder per cell.
  const [lines, width, cols] = await lua<[number, number, number]>(page,
    'return { vim.api.nvim_buf_line_count(0), vim.fn.winwidth(0), vim.fn.strchars(vim.fn.getline(1)) }');
  expect(cols).toBe(Math.min(width, 255));
  expect(lines).toBeLessThanOrEqual(2);
  expect(await lua<boolean>(page, 'return vim.bo.modifiable or vim.bo.modified')).toBe(false);

  // The picture is drawn where its cells are (no cursor drawn over it).
  await expect.poll(() => pixelAt(page, 0, 0)).toEqual([255, 0, 0]);
  await expect.poll(() => pixelAt(page, 0, 5)).toEqual([255, 0, 0]);

  // A float covers it like text.
  await lua(page, `local b = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_open_win(b, false, { relative = 'editor', row = 0, col = 0, width = 3, height = 1 })`);
  await expect.poll(() => pixelAt(page, 0, 1)).not.toEqual([255, 0, 0]);
  await expect.poll(() => pixelAt(page, 0, 5)).toEqual([255, 0, 0]);

  // A narrower window fits it again.
  await lua(page, 'for _, w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).relative ~= "" then vim.api.nvim_win_close(w, true) end end');
  await ex(page, 'vsplit');
  await expect.poll(() => lua<number>(page, 'return vim.fn.strchars(vim.fn.getline(1))')).toBe(await lua<number>(page, 'return vim.fn.winwidth(0)'));

  // A file that isn't an image says so; image buffers aren't written.
  await lua(page, "local f = io.open(vim.fn.expand('~/bad.png'), 'wb') f:write('nope') f:close()");
  await ex(page, 'edit ~/bad.png');
  await expect.poll(() => lua<string>(page, 'return vim.fn.getline(1)')).toMatch(/^Can't show this image/);
  await ex(page, 'edit ~/red.png');
  await lua(page, 'pcall(vim.cmd, "write!")');
  expect(await lua<number>(page, "return vim.fn.getfsize(vim.fn.expand('~/red.png'))")).toBeGreaterThan(100);
  expect(await lua<string>(page, "return vim.fn.readfile(vim.fn.expand('~/red.png'), 'b', 1)[1]:sub(2, 4)")).toBe('PNG');
  expect(pageErrors).toEqual([]);
});
