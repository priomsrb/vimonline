import { expect, test, type Page } from '@playwright/test';
import { collectPageErrors, lua, openEditor } from '../helpers';

type Renderer = {
  canvas: HTMLCanvasElement;
  back: HTMLCanvasElement;
  setSmoothScroll(ms: number): void;
  smooth: { anims: Map<string, unknown>; host: HTMLElement | null; mode: 'layer' | 'canvas' };
};

/** One wheel notch at `x` (0–1 across the canvas): down if `steps` > 0, else up. */
async function wheel(page: Page, x: number, steps: number): Promise<void> {
  await page.evaluate(([x, steps]) => {
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    const box = r.canvas.getBoundingClientRect();
    r.canvas.dispatchEvent(new WheelEvent('wheel', {
      deltaY: Math.sign(steps) * 100,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      clientX: box.left + box.width * x,
      clientY: box.top + box.height / 3,
      bubbles: true,
      cancelable: true,
    }));
  }, [x, steps] as const);
}

// 'layer' is Chromium's (and the default), 'canvas' Firefox's; both run here.
for (const mode of ['layer', 'canvas'] as const) test(`smooth scrolling (${mode}) slides windows and leaves the screen exact`, async ({ page }) => {
  const errors = collectPageErrors(page);
  await openEditor(page);
  await page.evaluate((mode) => {
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    r.smooth.mode = mode;
  }, mode);
  await lua(page, `
    vim.g.vimonline_smooth_scroll = 400
    vim.cmd('enew')
    local l = {}
    for i = 1, 300 do l[i] = 'left ' .. i end
    vim.api.nvim_buf_set_lines(0, 0, -1, false, l)
    vim.cmd('vnew')
    for i = 1, 300 do l[i] = 'right ' .. i end
    vim.api.nvim_buf_set_lines(0, 0, -1, false, l)
    vim.cmd('redraw')
  `);

  // Both windows, both directions, with the left window's text changing mid-scroll.
  let sawSlide = false;
  for (let i = 0; i < 12; i++) {
    await wheel(page, i % 2 ? 0.25 : 0.75, i < 8 ? 1 : -1);
    if (i === 5) await lua(page, `vim.api.nvim_buf_set_lines(vim.fn.winbufnr(2), 0, 1, false, { 'edited' })`);
    await page.waitForTimeout(30);
    sawSlide ||= await page.evaluate((mode) => {
      const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
      const shown = [...(r.smooth.host?.children ?? [])].some((w) => !(w as HTMLElement).hidden);
      // A layer is shown in mode 'layer', and only then.
      return mode === 'layer' ? shown : r.smooth.anims.size > 0 && !shown;
    }, mode);
  }
  expect(sawSlide).toBe(true);

  // Once the slides end: no layer is left showing, and the canvas is exactly Neovim's screen.
  await expect.poll(() => page.evaluate(() => {
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    return r.smooth.anims.size;
  })).toBe(0);
  const result = await page.evaluate(() => {
    const r = (window as unknown as { editor: { renderer: Renderer } }).editor.renderer;
    const a = r.canvas.getContext('2d')!.getImageData(0, 0, r.canvas.width, r.canvas.height).data;
    const b = r.back.getContext('2d')!.getImageData(0, 0, r.back.width, r.back.height).data;
    let diff = 0;
    for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
    const shown = [...(r.smooth.host?.children ?? [])].filter((w) => !(w as HTMLElement).hidden).length;
    return { diff, shown };
  });
  expect(result).toEqual({ diff: 0, shown: 0 });
  const tops = await lua<number[]>(page, `return { vim.fn.line('w0', vim.fn.win_getid(1)), vim.fn.line('w0', vim.fn.win_getid(2)) }`);
  expect(Math.min(...tops)).toBeGreaterThan(1);
  expect(errors).toEqual([]);
});

test('smooth scrolling is off by default', async ({ page }) => {
  await openEditor(page);
  await lua(page, `
    local l = {}
    for i = 1, 300 do l[i] = 'line ' .. i end
    vim.api.nvim_buf_set_lines(0, 0, -1, false, l)
    vim.cmd('redraw')
  `);
  expect(await page.evaluate(() =>
    (window as unknown as { editor: { renderer: { smooth: { duration: number } } } }).editor.renderer.smooth.duration)).toBe(0);
  let sawSlide = false;
  for (let i = 0; i < 4; i++) {
    await wheel(page, 0.5, 1);
    await page.waitForTimeout(30);
    sawSlide ||= await page.evaluate(() =>
      (window as unknown as { editor: { renderer: Renderer } }).editor.renderer.smooth.anims.size > 0);
  }
  expect(sawSlide).toBe(false);
  expect(await lua<number>(page, `return vim.fn.line('w0')`)).toBeGreaterThan(1);
});
