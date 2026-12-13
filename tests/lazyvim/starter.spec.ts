// LazyVim/starter (https://github.com/LazyVim/starter) as a /<owner>/<repo> trial profile: the config
// is downloaded from GitHub, lazy.nvim bootstraps itself through the fake git, installs ~30 plugins,
// and then the features below exercise the workarounds in plugins.lua / search.lua / goto.lua.
//
// Slow and needs the network: run with `npm run test:lazyvim`. GITHUB_TOKEN is optional: past GitHub's
// 60 requests/hour the dev server's refs Worker takes over. A token is put where :VimOnlineGitHubToken
// keeps it, and only sent to GitHub.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  bufferLines, collectPageErrors, errorMessages, idleNormal, keys, lua, screenContains, screenText, tryLua,
  waitForNeovim,
} from '../helpers';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let pageErrors: string[];

/** Errors and warnings LazyVim showed (snacks.notifier keeps them; noice/notify don't reach :messages). */
async function notifications(levels = ['error', 'warn']): Promise<string[]> {
  return lua<string[]>(page, `
    local levels = ...
    local ok, history = pcall(function() return Snacks.notifier.get_history() end)
    if not ok then return {} end
    local out = {}
    for _, n in ipairs(history) do
      if vim.tbl_contains(levels, n.level) then out[#out + 1] = n.level .. ': ' .. tostring(n.msg) end
    end
    return out
  `, [levels]);
}

/** Every error so far: Neovim's messages, LazyVim's notifications, and the page's own. */
async function allErrors(): Promise<string[]> {
  return [
    ...(await errorMessages(page)),
    ...(await notifications()),
    // Failed requests are expected: the GitHub API's rate limit (403), jsDelivr misses; the app falls back.
    ...pageErrors.filter((e) => !/Failed to load resource/.test(e)),
  ];
}

/** All of lazy.nvim's plugins and whether each is installed. */
async function plugins(): Promise<Record<string, boolean>> {
  return lua(page, `
    local out = {}
    for name, p in pairs(require('lazy.core.config').plugins) do out[name] = p._.installed == true end
    return out
  `);
}

/** Wait until Neovim started and lazy.nvim has every plugin installed (it installs at startup). */
async function waitForLazyVim(timeout: number): Promise<void> {
  await waitForNeovim(page, timeout);
  await expect
    .poll(async () => {
      const p = await tryLua<Record<string, boolean>>(page, `
        local ok, cfg = pcall(require, 'lazy.core.config')
        if not ok then return {} end
        local out = {}
        for name, p in pairs(cfg.plugins) do out[name] = p._.installed == true end
        return out
      `);
      const all = Object.values(p ?? {});
      return all.length > 10 && all.every(Boolean);
    }, { timeout, intervals: [1000, 2000] })
    .toBe(true);
}

/** Close whatever floating window is open (lazy's install window, a picker…) and get back to normal mode. */
async function closeFloats(): Promise<void> {
  await keys(page, 'Escape');
  await lua(page, `
    for _, w in ipairs(vim.api.nvim_list_wins()) do
      if vim.api.nvim_win_get_config(w).relative ~= '' then pcall(vim.api.nvim_win_close, w, true) end
    end
  `);
  await idleNormal(page);
}

/** A small project to search in: ~/proj with a few files. */
async function makeProject(): Promise<void> {
  await lua(page, `
    local dir = vim.fn.expand('~/proj')
    vim.fn.mkdir(dir .. '/src', 'p')
    vim.fn.writefile({ 'local M = {}', '', 'function M.greet(name)', '  return "hello " .. name', 'end', '', 'return M' }, dir .. '/src/greet.lua')
    vim.fn.writefile({ '# Project', '', 'The needle is here.' }, dir .. '/README.md')
    vim.fn.writefile({ 'alpha beta gamma delta', 'gamma_long_identifier' }, dir .. '/words.txt')
    vim.cmd.cd(dir)
  `);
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
  await page.goto('/LazyVim/starter');
  await waitForLazyVim(5 * 60_000);
});

test.afterAll(async () => {
  await context?.close();
});

test.afterEach(async ({}, testInfo) => {
  // Leave a picture of the screen in the report: much easier to read than a trace for a canvas app.
  if (page && testInfo.status !== testInfo.expectedStatus) {
    await testInfo.attach('screen.txt', { body: (await screenText(page).catch(() => [])).join('\n') });
  }
});

test('installs every plugin and starts without errors', async () => {
  const p = await plugins();
  expect(Object.keys(p).length).toBeGreaterThan(20);
  expect(Object.entries(p).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  // Not stuck at "Press ENTER" (noice's ffi reads used to fail on every message).
  expect((await lua<{ blocking: boolean }>(page, 'return vim.api.nvim_get_mode()')).blocking).toBe(false);
  // blink.cmp on its release (version = "*"), not `main`: tags come through the refs Worker.
  const blink = await lua<string | null>(page, `
    local p = require('lazy.core.config').plugins['blink.cmp']
    local info = require('lazy.manage.git').info(p.dir, true)
    return info and info.tag or vim.NIL
  `);
  expect(blink).toMatch(/^v\d/);
  expect(await allErrors()).toEqual([]);
});

test('restarts with the installed plugins and shows the dashboard', async () => {
  // Let the session be saved, then reload: the second start must use the stored plugins.
  await page.waitForTimeout(6000);
  await page.reload();
  await waitForNeovim(page, 60_000);
  await screenContains(page, /Find File/, 30_000);
  await screenContains(page, /Restore Session/);
  await idleNormal(page);
  // Dashboard is drawn by snacks.nvim, not left as plain text in a normal buffer.
  expect(await lua(page, 'return vim.bo.filetype')).toBe('snacks_dashboard');
  expect(await allErrors()).toEqual([]);
});

test('which-key shows the leader menu', async () => {
  await keys(page, ' ');
  await screenContains(page, /file\/find/);
  await keys(page, 'Escape');
  await idleNormal(page);
});

test('<leader>ff finds files (fd in Lua)', async () => {
  await makeProject();
  await keys(page, ' ', 'f', 'f');
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('snacks_picker_input');
  await screenContains(page, 'greet.lua');
  await screenContains(page, 'README.md');
  await keys(page, 'gree');
  // Enter picks whatever is selected: wait until the filter has caught up with the typing.
  await expect
    .poll(() => tryLua(page, "local p = Snacks.picker.get()[1] local it = p and p:current() return it and it.file or ''"))
    .toMatch(/greet\.lua$/);
  await keys(page, 'Enter');
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('greet.lua');
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test('<leader>sg greps (rg in Lua)', async () => {
  await keys(page, ' ', 's', 'g');
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('snacks_picker_input');
  await keys(page, 'needle');
  await screenContains(page, 'The needle is here.');
  await keys(page, 'Enter');
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('README.md');
  await expect.poll(() => tryLua(page, 'return vim.api.nvim_win_get_cursor(0)[1]')).toBe(3);
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test('<leader>e opens the explorer (file watching as stat timers)', async () => {
  await keys(page, ' ', 'e');
  await expect
    .poll(() => tryLua(page, `
      for _, w in ipairs(vim.api.nvim_list_wins()) do
        if vim.bo[vim.api.nvim_win_get_buf(w)].filetype == 'snacks_picker_list' then return true end
      end
      return false
    `))
    .toBe(true);
  await screenContains(page, 'words.txt');
  // A file created behind its back shows up (fs_event is emulated by polling).
  await lua(page, "vim.fn.writefile({ 'x' }, vim.fn.expand('~/proj/new_file.txt'))");
  await screenContains(page, 'new_file.txt', 15_000);
  await keys(page, ' ', 'e');
  await closeFloats();
  expect(await allErrors()).toEqual([]);
});

test('f/t motions and flash jump (flash.hacks patched)', async () => {
  await lua(page, "vim.cmd.edit(vim.fn.expand('~/proj/words.txt'))");
  await idleNormal(page);
  await keys(page, 'g', 'g', '0', 'f', 'g');
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([1, 11]);
  await keys(page, 't', 'd');
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([1, 16]);
  await keys(page, 'F', 'a');
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([1, 15]);
  await keys(page, 'T', 'l');
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([1, 2]);

  // s + pattern shows labels; typing a label jumps there.
  await keys(page, 'g', 'g', '0', 's', 'gamma_');
  // The label is a one-letter virtual text in flash's namespace.
  const findLabel = () => tryLua<string | null>(page, `
    local ns = vim.api.nvim_get_namespaces()['flash']
    if not ns then return vim.NIL end
    for _, m in ipairs(vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })) do
      local vt = m[4].virt_text
      if vt and vt[1] and vt[1][1]:match('^%a$') then return vt[1][1] end
    end
    return vim.NIL
  `);
  await expect.poll(findLabel).toMatch(/^[a-z]$/i);
  await keys(page, (await findLabel())!);
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([2, 0]);
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test('blink.cmp completes words (Lua matcher, goto rewritten)', async () => {
  await keys(page, 'G', 'o', 'gamma_lo');
  await expect.poll(() => tryLua(page, "return require('blink.cmp').is_visible()")).toBe(true);
  await screenContains(page, 'gamma_long_identifier');
  await keys(page, 'Enter', 'Escape');
  await expect.poll(() => bufferLines(page)).toEqual(['alpha beta gamma delta', 'gamma_long_identifier', 'gamma_long_identifier']);
  // The native matcher can't load here; the Lua one must be in use.
  expect(await lua(page, "return require('blink.cmp.config').fuzzy.implementation")).not.toBe('rust');
  await keys(page, 'u');
  await idleNormal(page);
  await lua(page, "vim.cmd('silent! write')");
  expect(await allErrors()).toEqual([]);
});

test('Lua files get treesitter highlighting', async () => {
  await lua(page, "vim.cmd.edit(vim.fn.expand('~/proj/src/greet.lua'))");
  await idleNormal(page);
  await expect
    .poll(() => tryLua(page, 'return vim.treesitter.highlighter.active[vim.api.nvim_get_current_buf()] ~= nil'))
    .toBe(true);
  expect(await allErrors()).toEqual([]);
});

test('<leader>sr search and replace across files (grug-far, rg --json/--passthru)', async () => {
  await lua(page, `
    vim.fn.writefile({ 'one needle', 'two needle' }, vim.fn.expand('~/proj/more.txt'))
    vim.cmd.edit(vim.fn.expand('~/proj/words.txt'))
  `);
  await idleNormal(page);
  // From a .txt buffer LazyVim fills in the files filter "*.txt", so README.md must stay as it is.
  await keys(page, ' ', 's', 'r');
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('grug-far');
  // grug-far opens in insert mode on its Search field.
  await expect.poll(() => tryLua(page, 'return vim.api.nvim_get_mode().mode')).toBe('i');
  await keys(page, 'needle');
  await screenContains(page, 'two needle', 15_000);
  // Next field: Replace.
  await keys(page, 'Escape', 'j', 'A', 'pin', 'Escape');
  await screenContains(page, 'two pin');
  // \r: replace (LazyVim's localleader is \).
  await keys(page, '\\', 'r');
  await expect
    .poll(() => tryLua(page, "return vim.fn.readfile(vim.fn.expand('~/proj/more.txt'))"), { timeout: 15_000 })
    .toEqual(['one pin', 'two pin']);
  expect(await lua(page, "return vim.fn.readfile(vim.fn.expand('~/proj/README.md'))[3]")).toBe('The needle is here.');
  await lua(page, "vim.cmd('bwipeout!')");
  await closeFloats();
  expect(await allErrors()).toEqual([]);
});

test('<C-/> terminal says there is no shell instead of breaking', async () => {
  await keys(page, 'Control+/');
  await screenContains(page, "there's no shell here");
  // Close it like any terminal, and Neovim keeps answering.
  await keys(page, 'Control+/');
  await closeFloats();
  expect(await allErrors()).toEqual([]);
});

test(':Lazy and :Mason open and close', async () => {
  await keys(page, ':', 'Lazy', 'Enter');
  await screenContains(page, /Total: \d+ plugins/);
  await keys(page, 'q');
  await idleNormal(page);
  await keys(page, ':', 'Mason', 'Enter');
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('mason');
  await keys(page, 'q');
  await idleNormal(page);
  expect(await allErrors()).toEqual([]);
});

test(':checkhealth runs to the end', async () => {
  test.setTimeout(180_000);
  await keys(page, ':', 'checkhealth', 'Enter');
  // It opens a health:// buffer in a new tab and fills it in check by check (ulimit, ls-remote `^{}`,
  // exepath… used to crash or hang here). Done once the last of Neovim's own checks is in.
  const report = `
    for _, b in ipairs(vim.api.nvim_list_bufs()) do
      if vim.api.nvim_buf_get_name(b):match('^health:') then
        return table.concat(vim.api.nvim_buf_get_lines(b, 0, -1, false), '\\n')
      end
    end
    return ''
  `;
  await expect.poll(() => tryLua<string>(page, report), { timeout: 120_000 }).toMatch(/^vim\.treesitter:/m);
  const text = (await lua<string>(page, report));
  expect(text).toMatch(/ripgrep .*Vim Online/);
  expect(text).toMatch(/git version .*Vim Online/);
  expect(text).toMatch(/ulimit -n/);
  await idleNormal(page);
  await keys(page, ':', 'tabclose', 'Enter');
  await closeFloats();
});
