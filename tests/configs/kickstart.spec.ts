// kickstart.nvim (https://github.com/nvim-lua/kickstart.nvim) as a /<owner>/<repo> trial profile. It
// installs its ~18 plugins with Neovim's own vim.pack (through the fake git), which asks
// "Proceed? [Y]es, (N)o, (A)lways" first, and its nvim-treesitter (main branch) wants to build
// parsers. Covers goto.lua's break out of nested loops (guess-indent.nvim) and plugins.lua's
// nvim-treesitter patch.
//
// Slow and needs the network: run with `npm run test:configs`. GITHUB_TOKEN is optional (see
// tests/lazyvim/starter.spec.ts).
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  bufferLines, collectPageErrors, errorMessages, idleNormal, keys, lua, screenContains, screenText, tryLua,
  waitForNeovim,
} from '../helpers';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let pageErrors: string[];

/** Every error so far: Neovim's messages and the page's own. */
async function allErrors(): Promise<string[]> {
  return [
    ...(await errorMessages(page)),
    // Failed requests are expected: the GitHub API's rate limit (403), jsDelivr misses; the app falls back.
    ...pageErrors.filter((e) => !/Failed to load resource/.test(e)),
  ];
}

/** Past "Press ENTER" (messages from the install) and back in normal mode. */
async function settle(): Promise<void> {
  await expect
    .poll(async () => {
      const mode = await tryLua<string>(page, 'return vim.api.nvim_get_mode().mode');
      if (mode === 'r' || mode === 'rm') await keys(page, 'Enter');
      return mode;
    }, { timeout: 20_000 })
    .toBe('n');
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const token = process.env.GITHUB_TOKEN;
  if (token) {
    await context.addInitScript((t) => localStorage.setItem('vimonline.githubToken', t), token);
  }
  page = await context.newPage();
  pageErrors = collectPageErrors(page);
  await page.goto('/nvim-lua/kickstart.nvim');
  // The config downloads before Neovim (and the editor) start. (Until then window.editor is <main id="editor">.)
  await page.waitForFunction(() => (window as { editor?: { renderer?: unknown } }).editor?.renderer, null, {
    timeout: 2 * 60_000,
  });
  // vim.pack asks before its first install; "Always" covers the rest of the session.
  await screenContains(page, 'Proceed? [Y]es, (N)o, (A)lways', 3 * 60_000);
  await page.keyboard.type('a');
  await waitForNeovim(page, 5 * 60_000);
  await settle();
});

test.afterAll(async () => {
  await context?.close();
});

test.afterEach(async ({}, testInfo) => {
  if (page && testInfo.status !== testInfo.expectedStatus) {
    await testInfo.attach('screen.txt', { body: (await screenText(page).catch(() => [])).join('\n') });
  }
});

test('installs every plugin with vim.pack and starts without errors', async () => {
  const packs = await lua<{ name: string; active: boolean }[]>(page, `
    local out = {}
    for _, p in ipairs(vim.pack.get()) do out[#out + 1] = { name = p.spec.name, active = p.active } end
    return out
  `);
  expect(packs.length).toBeGreaterThan(15);
  expect(packs.filter((p) => !p.active)).toEqual([]);
  const messages = await lua<string>(page, "return vim.api.nvim_exec2('messages', { output = true }).output");
  // nvim-treesitter is told not to download (curl) and build parsers, once, without an error each.
  expect(messages).not.toMatch(/curl/);
  expect(messages).toMatch(/nvim-treesitter can't build parsers in the browser \(bash/);
  expect(await allErrors()).toEqual([]);
});

test('restarts with the installed plugins, quietly', async () => {
  await page.waitForTimeout(6000);
  await page.reload();
  await waitForNeovim(page, 60_000);
  const messages = await lua<string>(page, "return vim.api.nvim_exec2('messages', { output = true }).output");
  expect(messages).not.toMatch(/Proceed|Installing plugins|nvim-treesitter/);
  await settle();
  expect(await allErrors()).toEqual([]);
});

test('guess-indent.nvim runs (goto out of nested loops rewritten)', async () => {
  await lua(page, `
    vim.cmd.enew()
    vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'if x then', '\\tif y then', '\\t\\tz()', '\\tend', 'end' })
    vim.bo.expandtab = true
    vim.cmd('GuessIndent')
  `);
  expect(await lua(page, 'return vim.bo.expandtab')).toBe(false);
  await lua(page, "vim.cmd('bwipeout!')");
  expect(await allErrors()).toEqual([]);
});

test('Lua files get treesitter highlighting from the parser Neovim ships', async () => {
  await lua(page, `
    local dir = vim.fn.expand('~/proj')
    vim.fn.mkdir(dir .. '/src', 'p')
    vim.fn.writefile({ 'local M = {}', '', 'function M.greet(name)', '  return "hello " .. name', 'end', '', 'return M' }, dir .. '/src/greet.lua')
    vim.fn.writefile({ '# Project', '', 'The needle is here.' }, dir .. '/README.md')
    vim.fn.writefile({ 'alpha beta gamma delta', 'gamma_long_identifier' }, dir .. '/words.txt')
    vim.cmd.cd(dir)
    vim.cmd.edit('src/greet.lua')
  `);
  await idleNormal(page);
  await expect
    .poll(() => tryLua(page, 'return vim.treesitter.highlighter.active[vim.api.nvim_get_current_buf()] ~= nil'))
    .toBe(true);
  expect(await allErrors()).toEqual([]);
});

test('which-key shows the leader menu', async () => {
  await keys(page, ' ');
  await screenContains(page, /\[S\]earch/);
  await keys(page, 'Escape');
  await idleNormal(page);
});

test('<leader>sf finds files (Telescope, fd in Lua)', async () => {
  await keys(page, ' ', 's', 'f');
  await screenContains(page, 'src/greet.lua');
  await screenContains(page, 'README.md');
  await keys(page, 'words');
  await screenContains(page, / 1 \/ \d+/); // matched / total
  await keys(page, 'Enter');
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('words.txt');
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test('<leader>sg greps (Telescope live grep, rg in Lua)', async () => {
  await keys(page, ' ', 's', 'g');
  await screenContains(page, 'Live Grep');
  await keys(page, 'needle');
  await screenContains(page, 'README.md:3:5:The needle is here.');
  await keys(page, 'Enter');
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('README.md');
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test('blink.cmp completes paths', async () => {
  // kickstart's sources are lsp, path and snippets (no buffer words); path needs no language server.
  await lua(page, "vim.cmd.edit('words.txt')");
  await idleNormal(page);
  await keys(page, 'G', 'o', './REA');
  await expect.poll(() => tryLua(page, "return require('blink.cmp').is_visible()")).toBe(true);
  await screenContains(page, 'README.md');
  // kickstart's blink keymap preset is 'default': <C-y> accepts.
  await keys(page, 'Control+y', 'Escape');
  await expect.poll(() => bufferLines(page)).toEqual(['alpha beta gamma delta', 'gamma_long_identifier', './README.md']);
  await keys(page, 'u');
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});
