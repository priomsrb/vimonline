// Draws the README's screenshots into docs/images/: the start screen (hero), LazyVim installing and running,
// the config import dialog and the extra keys row on a phone. Default colours throughout: what a new visitor sees. Run by hand with the
// dev server up (`npm run dev`), after the UI changes enough that a picture is out of date:
//   node scripts/make-readme-images.mjs [hero|lazyvim|import|mobile ...]
// With no names it draws all four. `lazyvim` downloads LazyVim/starter and its plugins (a few minutes);
// GITHUB_TOKEN (environment or .env.local) is optional, as for `npm run test:lazyvim`.
import { chromium, devices } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'docs', 'images');
const base = process.env.BASE_URL ?? 'http://localhost:5173';
if (existsSync(join(root, '.env.local'))) process.loadEnvFile(join(root, '.env.local'));

// --- helpers (the same idea as tests/helpers.ts, without Playwright's test runner) ---

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function lua(page, code, args = [], timeoutMs = 5000) {
  return page.evaluate(
    ([code, args, timeoutMs]) =>
      Promise.race([
        window.editor.nvim.request('nvim_exec_lua', [code, args]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Neovim did not answer')), timeoutMs)),
      ]),
    [code, args, timeoutMs],
  );
}

/** Poll `fn` until it returns something truthy (errors count as not yet). */
async function until(what, fn, timeout = 45_000, interval = 500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const screenText = (page) =>
  page.evaluate(() =>
    window.editor.renderer.snapshot().lines.map((cells) => cells.map(([t, , n]) => t.repeat(n)).join('')).join('\n'),
  );

async function waitForNeovim(page, timeout = 45_000) {
  await until('Neovim to start', () => page.evaluate(() => !!window.editor) && lua(page, 'return vim.v.vim_did_enter == 1', [], 2000), timeout);
  await page.evaluate(() => window.editor.focus());
}

/** Normal mode, nothing pending, and long enough for the scrollbars to fade (src/ui/scrollbars.ts). */
async function settle(page) {
  await until('normal mode', () =>
    lua(page, 'local m = vim.api.nvim_get_mode() return not m.blocking and m.mode == "n"', [], 2000),
  );
  await sleep(2000);
}

/** A fresh profile each time (nothing saved), with / opening the editor rather than the about page. */
async function newContext(browser, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
  await context.addInitScript((token) => {
    localStorage.setItem('vimonline.startPage', 'editor');
    if (token) localStorage.setItem('vimonline.githubToken', token);
  }, process.env.GITHUB_TOKEN ?? '');
  return context;
}

/** Put files from this repo into Neovim's ~/vimonline. */
async function copyIntoHome(page, files) {
  for (const f of files) {
    const lines = readFileSync(join(root, f), 'utf8').replace(/\n$/, '').split('\n');
    await lua(page, `
      local path, lines = ...
      path = vim.fn.expand('~/vimonline/' .. path)
      vim.fn.mkdir(vim.fn.fnamemodify(path, ':h'), 'p')
      vim.fn.writefile(lines, path)
    `, [f, lines]);
  }
}

function out(name) {
  mkdirSync(outDir, { recursive: true });
  return join(outDir, name);
}

// --- the pictures ---

/** The start screen a new visitor sees (src/nvim/intro.lua): own profile, no config, nothing opened. */
async function hero(browser) {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(base);
  await waitForNeovim(page);
  await until('the start screen', async () => /Getting started/.test(await screenText(page)));
  await settle(page);
  await page.screenshot({ path: out('start-screen.png') });
  await context.close();
}

/**
 * LazyVim/starter: lazy.nvim's window while it installs the plugins on the first visit, then (after a
 * restart) a file, the explorer and which-key's leader menu.
 */
async function lazyvim(browser) {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`${base}/LazyVim/starter`);
  // Neovim's runtime may still be downloading in the middle of the screen; the plugins' corner note stays.
  await page.addStyleTag({ content: '#status { display: none !important; }' });
  // Mid-install: some plugins cloned, more to go. It happens before VimEnter and takes seconds, while
  // Neovim is too busy to answer requests, so watch what's drawn: lazy.nvim's "Tasks: done/total".
  await until('lazy.nvim to be part way through', async () => {
    const m = /Tasks: (\d+)\/(\d+)/.exec(await screenText(page));
    return m && +m[2] > 20 && +m[1] >= +m[2] * 0.25 && +m[1] <= +m[2] * 0.75;
  }, 5 * 60_000, 100);
  await page.screenshot({ path: out('lazyvim-install.png') });
  await waitForNeovim(page, 5 * 60_000);
  await until('LazyVim to install its plugins', () =>
    lua(page, `
      local ok, cfg = pcall(require, 'lazy.core.config')
      if not ok then return false end
      local n, all = 0, true
      for _, p in pairs(cfg.plugins) do n = n + 1 all = all and p._.installed == true end
      return n > 10 and all
    `, [], 2000), 5 * 60_000);
  // Restart with the installed plugins (as a returning visitor would see it), with a project to show.
  await sleep(6000);
  await page.reload();
  await waitForNeovim(page, 60_000);
  await until('the dashboard', async () => /Find File/.test(await screenText(page)), 30_000);
  await copyIntoHome(page, ['src/ui/keys.ts', 'src/ui/mobile-keys.ts', 'src/nvim/session.lua', 'src/nvim/intro.lua', 'README.md']);
  await lua(page, `
    vim.cmd.cd(vim.fn.expand('~/vimonline'))
    vim.cmd.edit('src/nvim/intro.lua')
  `);
  await settle(page);
  await page.keyboard.press(' ');
  await page.keyboard.press('e');
  await until('the explorer', () =>
    lua(page, `
      for _, w in ipairs(vim.api.nvim_list_wins()) do
        if vim.bo[vim.api.nvim_win_get_buf(w)].filetype == 'snacks_picker_list' then return true end
      end
      return false
    `, [], 2000));
  // Back to the file, then the leader menu.
  await lua(page, `
    for _, w in ipairs(vim.api.nvim_list_wins()) do
      if vim.fn.expand('#' .. vim.api.nvim_win_get_buf(w) .. ':t') == 'intro.lua' then vim.api.nvim_set_current_win(w) end
    end
  `);
  await settle(page);
  await page.keyboard.press(' ');
  await until('which-key', async () => /file\/find/.test(await screenText(page)), 10_000);
  await sleep(800);
  await page.screenshot({ path: out('lazyvim.png') });
  await context.close();
}

/** The import dialog over the start screen. */
async function importDialog(browser) {
  const context = await newContext(browser, { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(base);
  await waitForNeovim(page);
  await settle(page);
  await lua(page, "vim.cmd('VimOnlineConfigImport')");
  const dialog = page.getByRole('dialog', { name: 'Import your config' });
  await dialog.waitFor();
  await sleep(500);
  const box = await dialog.boundingBox();
  const pad = 32;
  await page.screenshot({
    path: out('config-import.png'),
    clip: { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad },
  });
  await context.close();
}

/**
 * A phone with its on-screen keyboard up: a few lines of code above the extra keys row. Only the bottom
 * of the screen, so the row stands out (the viewport's height stands in for the space the keyboard leaves).
 */
async function mobile(browser) {
  // Chromium with touch, so (pointer: coarse) matches and 'auto' shows the row.
  const phone = devices['Pixel 7'];
  const context = await newContext(browser, { ...phone, viewport: { width: phone.viewport.width, height: 250 } });
  const page = await context.newPage();
  await page.goto(base);
  await waitForNeovim(page);
  // No keys from here: a hardware Esc or Ctrl would hide the row.
  await lua(page, `
    local lines = {
      'function greet(name) {',
      '  return \`Hello, \${name}!\`;',
      '}',
      '',
      'console.log(greet("world"));',
    }
    vim.fn.writefile(lines, vim.fn.expand('~/hello.js'))
    vim.cmd.edit('~/hello.js')
    vim.api.nvim_win_set_cursor(0, { 5, 0 })
  `);
  await until('the extra keys', () => page.locator('.mobile-keys').isVisible());
  await settle(page);
  await page.screenshot({ path: out('mobile.png') });
  await context.close();
}

const all = { hero, lazyvim, import: importDialog, mobile };
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(all);
for (const n of names) if (!all[n]) throw new Error(`unknown picture "${n}" (${Object.keys(all).join(', ')})`);

const browser = await chromium.launch();
try {
  for (const n of names) {
    console.log(`drawing ${n}…`);
    await all[n](browser);
  }
  console.log(`wrote ${outDir}`);
} finally {
  await browser.close();
}
