import { expect, test } from '@playwright/test';
import { bufferLines, collectPageErrors, ex, idleNormal, keys, lua, openEditor, screenContains } from '../helpers';

// ?bare runs Neovim's official build as downloaded, without our Lua (src/bare.ts): it must keep
// starting and editing, or it's no use for comparing against.
test('?bare starts stock Neovim without our changes and edits', async ({ page }) => {
  const pageErrors = collectPageErrors(page);
  await openEditor(page, '/?bare');
  // Stock Neovim's own intro screen, and none of Vim Online's Lua loaded.
  await screenContains(page, 'Nvim is open source and freely distributable');
  expect(await lua<boolean>(page, 'return _G.VimOnline == nil')).toBe(true);
  expect(await lua<number>(page, "return vim.fn.exists(':VimOnlineClearAll')")).toBe(0);
  expect(await lua<string>(page, 'return vim.env.VIMRUNTIME')).toBe('/runtime');
  // The whole runtime is there from the start (nvim.data), not fetched lazily.
  expect(await lua<number>(page, "return vim.fn.filereadable('/runtime/doc/help.txt')")).toBe(1);

  await keys(page, 'i', 'hello bare', 'Escape');
  await idleNormal(page);
  expect(await bufferLines(page)).toEqual(['hello bare']);
  await ex(page, 'help');
  await expect.poll(() => lua<string>(page, 'return vim.bo.filetype')).toBe('help');
  expect(pageErrors).toEqual([]);
});
