// The import dialog (:VimOnlineConfigImport): pasting what its terminal commands copy, pasting a
// single file's text, and the start screen's Import link.
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { copyCommands } from '../../src/config/copy-commands';
import { ex, idleNormal, lua, openEditor, screenContains, screenText, tryLua } from '../helpers';

/**
 * Run the dialog's Linux folder command for `flavor` with ~ as `home`, without the clipboard part:
 * what it would have copied.
 */
function copiedBy(flavor: 'nvim' | 'vim', home: string): string {
  const cmd = copyCommands('linux', flavor).folder.replace(/ \| sh -c .*$/, '');
  return execSync(cmd.replaceAll('~', home), { shell: '/bin/sh', encoding: 'utf8' });
}

/** Paste `text` into the dialog, as Ctrl+V would. */
async function paste(page: Page, text: string): Promise<void> {
  await page.locator('.import-paste').evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

async function applyAndWait(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Apply and restart' }).click();
}

let home: string;
test.beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'vimonline-import-')); });
test.afterEach(() => rmSync(home, { recursive: true, force: true }));

test('a whole Neovim config folder copied by the terminal command', async ({ page }) => {
  mkdirSync(join(home, '.config/nvim/lua/me'), { recursive: true });
  mkdirSync(join(home, '.config/nvim/.git'));
  writeFileSync(join(home, '.config/nvim/init.lua'), "require('me.opts')\n");
  writeFileSync(join(home, '.config/nvim/lua/me/opts.lua'), 'vim.g.imported = "folder"\n');
  writeFileSync(join(home, '.config/nvim/.git/HEAD'), 'ref: refs/heads/main\n');
  const copied = copiedBy('nvim', home);

  await openEditor(page);
  await ex(page, 'VimOnlineConfigImport');
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await paste(page, copied);
  await expect(page.locator('.import-summary')).toHaveText(/Found a Neovim config folder: 2 files, starting with init\.lua\./);
  await expect(page.locator('.import-paste')).toBeHidden();
  await applyAndWait(page);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('folder');
  expect(await lua(page, 'return vim.uv.fs_stat(vim.fn.expand("~/.config/nvim/.git")) == nil')).toBe(true);
});

test('a Vim config (.vimrc and .vim) copied by the terminal command', async ({ page }) => {
  mkdirSync(join(home, '.vim/plugin'), { recursive: true });
  mkdirSync(join(home, '.vim/plugged/foo'), { recursive: true });
  writeFileSync(join(home, '.vimrc'), 'set shiftwidth=5\n');
  writeFileSync(join(home, '.vim/plugin/mine.vim'), 'let g:imported = "vim"\n');
  writeFileSync(join(home, '.vim/plugged/foo/big.vim'), '" not wanted\n');
  const copied = copiedBy('vim', home);

  await openEditor(page);
  await ex(page, 'VimOnlineConfigImport');
  await paste(page, copied);
  await expect(page.locator('.import-summary')).toHaveText(/\.vimrc and \.vim folder.*2 files, starting with \.vimrc/);
  await applyAndWait(page);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('vim');
  expect(await lua(page, 'return vim.o.shiftwidth')).toBe(5);
});

test('pasted text of a single file, typed as Vim script', async ({ page }) => {
  await openEditor(page);
  await ex(page, 'VimOnlineConfigImport');
  // Pasted outside the text box: it lands there anyway.
  await page.getByRole('button', { name: 'Cancel' }).evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '" mine\nset shiftwidth=3\nlet g:imported = "text"\n');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.import-paste')).toHaveValue(/set shiftwidth=3/);
  await expect(page.locator('.import-kind')).toHaveValue('vimrc');
  await applyAndWait(page);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('text');
  expect(await lua(page, 'return vim.o.shiftwidth')).toBe(3);
  expect(await lua(page, 'return vim.fn.filereadable(vim.fn.expand("~/.vimrc"))')).toBe(1);
});

test('the start screen\'s Import link opens the dialog', async ({ page }) => {
  await openEditor(page);
  await screenContains(page, 'Import your existing config.');
  await idleNormal(page);
  const rows = await screenText(page);
  const row = rows.findIndex((r) => r.includes('Import your existing config'));
  const col = rows[row].indexOf('Import') + 2;
  const [columns, lines] = await lua<[number, number]>(page, 'return { vim.o.columns, vim.o.lines }');
  const box = (await page.locator('canvas').first().boundingBox())!;
  await page.mouse.click(box.x + (col + 0.5) * (box.width / columns), box.y + (row + 0.5) * (box.height / lines));
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});
