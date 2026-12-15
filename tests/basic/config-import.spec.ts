// The import dialog (:VimOnlineConfigImport): pasting what its terminal command copies, pasting a
// single file's text, and the start screen's Import link.
import { execSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { COPIED_MESSAGE, copyCommand } from '../../src/config/copy-commands';
import { ex, idleNormal, lua, openEditor, screenContains, screenText, tryLua } from '../helpers';

/**
 * Run the dialog's Linux command with ~ as `home` and a wl-copy that writes to a file: what it copied.
 * It must say it did.
 */
function copiedFrom(home: string): string {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'wl-copy'), `#!/bin/sh\ncat > '${home}/clipboard'\n`);
  chmodSync(join(bin, 'wl-copy'), 0o755);
  const out = execSync(copyCommand('linux').replaceAll('~', home), {
    shell: '/bin/sh', encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  expect(out.trim()).toBe(COPIED_MESSAGE);
  return readFileSync(join(home, 'clipboard'), 'utf8');
}

/** Paste `text` into the dialog, as Ctrl+V would. */
async function paste(page: Page, text: string): Promise<void> {
  await page.locator('.import-paste').evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

/** The confirmation dialog: check what it says it found, and apply. */
async function apply(page: Page, found: RegExp): Promise<void> {
  const confirm = page.getByRole('dialog', { name: /Use this as your/ });
  await expect(confirm).toContainText(found);
  await confirm.getByRole('button', { name: 'Apply and restart' }).click();
}

let home: string;
test.beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'vimonline-import-')); });
test.afterEach(() => rmSync(home, { recursive: true, force: true }));

test('a Neovim config folder copied by the terminal command (preferred over a .vimrc)', async ({ page }) => {
  mkdirSync(join(home, '.config/nvim/lua/me'), { recursive: true });
  mkdirSync(join(home, '.config/nvim/.git'));
  writeFileSync(join(home, '.config/nvim/init.lua'), "require('me.opts')\n");
  writeFileSync(join(home, '.config/nvim/lua/me/opts.lua'), 'vim.g.imported = "folder"\n');
  writeFileSync(join(home, '.config/nvim/.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(home, '.vimrc'), 'let g:imported = "vimrc"\n');
  const copied = copiedFrom(home);

  await openEditor(page);
  await ex(page, 'VimOnlineConfigImport');
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeHidden();
  // Straight to the confirmation: nothing to check in the import dialog.
  await paste(page, copied);
  await apply(page, /~\/\.config\/nvim/);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('folder');
  expect(await lua(page, 'return vim.uv.fs_stat(vim.fn.expand("~/.config/nvim/.git")) == nil')).toBe(true);
});

test('a Vim config (.vimrc and .vim) copied by the terminal command', async ({ page }) => {
  mkdirSync(join(home, '.vim/plugin'), { recursive: true });
  mkdirSync(join(home, '.vim/plugged/foo'), { recursive: true });
  writeFileSync(join(home, '.vimrc'), 'set shiftwidth=5\n');
  writeFileSync(join(home, '.vim/plugin/mine.vim'), 'let g:imported = "vim"\n');
  writeFileSync(join(home, '.vim/plugged/foo/big.vim'), '" not wanted\n');
  const copied = copiedFrom(home);

  await openEditor(page);
  await ex(page, 'VimOnlineConfigImport');
  await paste(page, copied);
  await apply(page, /~\/\.vimrc and ~\/\.vim/);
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
  await page.getByRole('button', { name: 'Continue' }).click();
  await apply(page, /set shiftwidth=3/);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('text');
  expect(await lua(page, 'return vim.o.shiftwidth')).toBe(3);
  expect(await lua(page, 'return vim.fn.filereadable(vim.fn.expand("~/.vimrc"))')).toBe(1);
});

test('the start screen\'s Import link opens the dialog', async ({ page }) => {
  await openEditor(page);
  await screenContains(page, 'You can import your existing config.');
  await idleNormal(page);
  const rows = await screenText(page);
  const row = rows.findIndex((r) => r.includes('You can import your existing config'));
  const col = rows[row].indexOf('import') + 2;
  const [columns, lines] = await lua<[number, number]>(page, 'return { vim.o.columns, vim.o.lines }');
  const box = (await page.locator('canvas').first().boundingBox())!;
  await page.mouse.click(box.x + (col + 0.5) * (box.width / columns), box.y + (row + 0.5) * (box.height / lines));
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('a config folder copied by the terminal command, imported on the about page: the editor starts with it', async ({ page }) => {
  // Its files are views of one unpacked .tar.gz: each buffer may go to Neovim's worker only once.
  mkdirSync(join(home, '.config/nvim/lua/me'), { recursive: true });
  writeFileSync(join(home, '.config/nvim/init.lua'), "require('me.opts')\n");
  writeFileSync(join(home, '.config/nvim/lua/me/opts.lua'), 'vim.g.imported = "about folder"\n');
  const copied = copiedFrom(home);

  await page.goto('/about');
  await page.getByRole('link', { name: ':VimOnlineConfigImport' }).click();
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await paste(page, copied);
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 45_000 }).toBe('about folder');
});
