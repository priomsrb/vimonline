import { expect, test } from '@playwright/test';
import {
  bufferLines, collectPageErrors, errorMessages, ex, idleNormal, keys, lua, openEditor, screenContains, screenText, tryLua,
  waitForNeovim,
} from '../helpers';

// Each test gets a fresh browser context: empty IndexedDB/localStorage, i.e. a first visit.

test('starts and shows the start screen without errors', async ({ page }) => {
  const pageErrors = collectPageErrors(page);
  await openEditor(page);
  await screenContains(page, 'Neovim in your browser');
  await screenContains(page, 'New to vim? Click here for the tutorial');
  await idleNormal(page);
  expect(await lua<string>(page, 'return vim.v.errmsg')).toBe('');
  expect(await errorMessages(page)).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('the start screen\'s "Click here" opens the tutor', async ({ page }) => {
  await openEditor(page);
  await screenContains(page, 'Click here');
  await idleNormal(page);
  const rows = await screenText(page);
  const row = rows.findIndex((r) => r.includes('Click here'));
  const col = rows[row].indexOf('Click here') + 2;
  // Cell size from the grid Neovim draws into the canvas.
  const [columns, lines] = await lua<[number, number]>(page, 'return { vim.o.columns, vim.o.lines }');
  const box = (await page.locator('canvas').first().boundingBox())!;
  await page.mouse.click(box.x + (col + 0.5) * (box.width / columns), box.y + (row + 0.5) * (box.height / lines));
  await expect.poll(() => tryLua<string>(page, 'return vim.bo.filetype')).toBe('tutor');
});

test('a command on the start screen runs when clicked', async ({ page }) => {
  await openEditor(page);
  await screenContains(page, ':help vimonline');
  await idleNormal(page);
  const rows = await screenText(page);
  const row = rows.findIndex((r) => r.includes(':help vimonline'));
  const col = rows[row].indexOf(':help vimonline') + 2;
  const [columns, lines] = await lua<[number, number]>(page, 'return { vim.o.columns, vim.o.lines }');
  const box = (await page.locator('canvas').first().boundingBox())!;
  await page.mouse.click(box.x + (col + 0.5) * (box.width / columns), box.y + (row + 0.5) * (box.height / lines));
  await expect.poll(() => tryLua<string>(page, 'return vim.fn.expand("%:t")')).toBe('vimonline.txt');
});

test('the start screen\'s "Vim Online" title opens the about page in a new tab', async ({ page, context, baseURL }) => {
  await openEditor(page);
  await screenContains(page, 'Neovim in your browser');
  await idleNormal(page);
  const rows = await screenText(page);
  const row = rows.findIndex((r) => r.trim() === 'Vim Online');
  const col = rows[row].indexOf('Vim Online') + 2;
  const [columns, lines] = await lua<[number, number]>(page, 'return { vim.o.columns, vim.o.lines }');
  const box = (await page.locator('canvas').first().boundingBox())!;
  const opened = context.waitForEvent('page');
  await page.mouse.click(box.x + (col + 0.5) * (box.width / columns), box.y + (row + 0.5) * (box.height / lines));
  expect((await opened).url()).toBe(new URL('about', baseURL).href);
});

/** Line, column (0-based) and top line of the current window. */
const CURSOR = 'local v = vim.fn.winsaveview() return { v.lnum, v.col, v.topline }';

// :Tutor edits a copy in /tmp, which isn't saved: the session would bring back an empty window.
test('the tutorial comes back where it was left after a reload', async ({ page }) => {
  await openEditor(page);
  await ex(page, 'Tutor');
  await expect.poll(() => tryLua<string>(page, 'return vim.bo.filetype')).toBe('tutor');
  // Let the session save that follows opening a file (300 ms) record the tutor window.
  await page.waitForTimeout(1000);
  await keys(page, '4', '0', 'G', 'w', 'w');
  await idleNormal(page);
  const before = await lua<number[]>(page, CURSOR);
  // Reload right away: the cursor comes from the page's live copy, not a session save.
  await page.reload();
  await waitForNeovim(page);
  await expect.poll(() => tryLua<string>(page, 'return vim.bo.filetype')).toBe('tutor');
  expect(await lua<number[]>(page, CURSOR)).toEqual(before);
  expect(before[0]).toBe(40);
  expect(before[1]).toBeGreaterThan(0);
  expect(await lua<number>(page, 'return vim.fn.line("$")')).toBeGreaterThan(100);
  // The dead copy is gone, not left as an empty buffer.
  expect(await lua<number>(page, 'return #vim.fn.getbufinfo({ buflisted = 1 })')).toBe(1);
});

test('the cursor and scroll come back after an immediate reload', async ({ page }) => {
  await openEditor(page);
  await lua(page, "local l = {} for i = 1, 200 do l[i] = 'line ' .. i .. ' with some words' end vim.fn.writefile(l, vim.fn.expand('~/long.txt'))");
  await ex(page, 'e ~/long.txt');
  await page.waitForTimeout(1000);
  await keys(page, '1', '2', '0', 'G', 'w', 'w');
  await idleNormal(page);
  const before = await lua<number[]>(page, CURSOR);
  await page.reload();
  await waitForNeovim(page);
  await expect.poll(() => tryLua<string>(page, 'return vim.api.nvim_buf_get_name(0)')).toBe('/home/user/long.txt');
  expect(await lua<number[]>(page, CURSOR)).toEqual(before);
  expect(before).toEqual([120, 9, expect.any(Number)]);
  expect(before[2]).toBeGreaterThan(1);
});

// :mksession leaves out windows on unnamed buffers unless 'sessionoptions' has "blank", and "blank"
// brings plugin windows back empty, so session.lua closes those again.
// The session also gives every such window its own new buffer: one shown in two windows must come
// back as one buffer, with its text, in both.
test('windows on unnamed buffers come back after a reload, plugin windows do not', async ({ page }) => {
  await openEditor(page);
  await lua(page, "vim.fn.writefile({ 'a' }, vim.fn.expand('~/a.txt'))");
  await ex(page, 'e ~/a.txt');
  await ex(page, 'vnew');
  await ex(page, 'new');
  await ex(page, "call setline(1, 'typed')");
  await ex(page, 'split');
  await ex(page, 'botright split');
  await ex(page, 'enew | setlocal buftype=nofile | file plugin-window');
  await ex(page, 'copen');
  await ex(page, 'wincmd t');
  // Name, buftype, first line, and whether it's the same buffer as the window before.
  const LAYOUT = `local prev
  return vim.tbl_map(function(w)
    local b = vim.api.nvim_win_get_buf(w)
    local same = b == prev
    prev = b
    return { vim.fn.fnamemodify(vim.api.nvim_buf_get_name(b), ':t'), vim.bo[b].buftype, vim.api.nvim_buf_get_lines(b, 0, 1, false)[1], same }
  end, vim.api.nvim_tabpage_list_wins(0))`;
  const restored = [['', '', 'typed', false], ['', '', 'typed', true], ['', '', '', false], ['a.txt', '', 'a', false]];
  expect(await lua(page, LAYOUT)).toEqual([...restored, ['plugin-window', 'nofile', '', false], ['', 'quickfix', '', false]]);
  await idleNormal(page);
  await lua(page, 'VimOnline.session.save(true)');
  await page.waitForTimeout(1000);
  await page.reload();
  await waitForNeovim(page);
  await expect.poll(() => tryLua(page, LAYOUT)).toEqual(restored);
});

test('a lost /tmp file is dropped after a reload, and the start screen shows', async ({ page }) => {
  await openEditor(page);
  await lua(page, "vim.fn.writefile({ 'scratch' }, '/tmp/scratch.txt')");
  await ex(page, 'e /tmp/scratch.txt');
  await idleNormal(page);
  await lua(page, 'VimOnline.session.save(true)');
  await page.waitForTimeout(1000);
  await page.reload();
  await waitForNeovim(page);
  await screenContains(page, 'Neovim in your browser');
  expect(await lua<string>(page, 'return vim.api.nvim_buf_get_name(0)')).toBe('');
});

test('basic editing through the keyboard', async ({ page }) => {
  await openEditor(page);

  // Insert, new lines, Esc.
  await keys(page, 'i', 'hello world', 'Enter', 'second line', 'Enter', 'third line', 'Escape');
  await expect.poll(() => bufferLines(page)).toEqual(['hello world', 'second line', 'third line']);
  await screenContains(page, 'second line');

  // Motions and operators: gg0, dw, dd, p, u, Ctrl+R ('nostartofline': gg keeps the column).
  await keys(page, 'g', 'g', '0', 'd', 'w');
  await expect.poll(() => bufferLines(page)).toEqual(['world', 'second line', 'third line']);
  await keys(page, 'j', 'd', 'd');
  await expect.poll(() => bufferLines(page)).toEqual(['world', 'third line']);
  await keys(page, 'p');
  await expect.poll(() => bufferLines(page)).toEqual(['world', 'third line', 'second line']);
  await keys(page, 'u');
  await expect.poll(() => bufferLines(page)).toEqual(['world', 'third line']);
  await keys(page, 'Control+r');
  await expect.poll(() => bufferLines(page)).toEqual(['world', 'third line', 'second line']);

  // Change word + dot repeat.
  await keys(page, 'g', 'g', '0', 'c', 'w', 'big', 'Escape', 'j', '0', '.');
  await expect.poll(() => bufferLines(page)).toEqual(['big', 'big line', 'second line']);

  // Visual line mode, yank, put.
  await keys(page, 'g', 'g', 'V', 'j', 'y', 'G', 'p');
  await expect.poll(() => bufferLines(page)).toEqual(['big', 'big line', 'second line', 'big', 'big line']);

  // Ex commands typed on the command line: substitute, global delete.
  await ex(page, '%s/big/small/g');
  await expect.poll(() => bufferLines(page)).toEqual(['small', 'small line', 'second line', 'small', 'small line']);
  await ex(page, 'g/second/d');
  await expect.poll(() => bufferLines(page)).toEqual(['small', 'small line', 'small', 'small line']);

  // Search.
  await keys(page, 'g', 'g', '0', '/', 'line', 'Enter');
  await expect.poll(() => lua(page, 'return vim.api.nvim_win_get_cursor(0)')).toEqual([2, 6]);

  await idleNormal(page);
  expect(await errorMessages(page)).toEqual([]);
});

test('files under ~ are written and survive a reload', async ({ page }) => {
  await openEditor(page);
  await lua(page, "vim.fn.mkdir(vim.fn.expand('~/notes'), 'p')");
  await ex(page, 'e ~/notes/todo.txt');
  await keys(page, 'i', 'buy milk', 'Escape');
  await ex(page, 'w');
  await expect
    .poll(() => lua(page, "return vim.fn.readfile(vim.fn.expand('~/notes/todo.txt'))"))
    .toEqual(['buy milk']);
  await idleNormal(page);

  // Let the periodic session save (every 5 s, session.lua) record the open buffer; the save on
  // pagehide is best effort. The write itself goes to IndexedDB right away (fs-sync).
  await page.waitForTimeout(6000);
  await page.reload();
  await waitForNeovim(page);
  await expect
    .poll(() => tryLua(page, "return vim.fn.readfile(vim.fn.expand('~/notes/todo.txt'))"))
    .toEqual(['buy milk']);
  // The session brings the file back as the current buffer.
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('todo.txt');
});

test('unsaved changes come back after a reload (hot exit)', async ({ page }) => {
  await openEditor(page);
  await ex(page, 'e ~/draft.txt');
  await keys(page, 'i', 'not saved yet', 'Escape');
  await idleNormal(page);
  // Reload right away: the live copy is written synchronously on pagehide (live-unsaved.ts), so the
  // change must come back even though no periodic session save ran since it was typed.
  await page.reload();
  await waitForNeovim(page);
  const draft = `
    local b = vim.fn.bufnr(vim.fn.expand('~/draft.txt'))
    if b < 0 then return vim.NIL end
    return { lines = vim.api.nvim_buf_get_lines(b, 0, -1, false), modified = vim.bo[b].modified }
  `;
  await expect.poll(() => tryLua(page, draft)).toEqual({ lines: ['not saved yet'], modified: true });
});

test('runtime files load on demand (:help, filetype plugins, syntax)', async ({ page }) => {
  await openEditor(page);
  await ex(page, 'help vimonline');
  await expect.poll(() => tryLua(page, 'return vim.bo.buftype')).toBe('help');
  await screenContains(page, /vimonline/i);
  await ex(page, 'help usr_01.txt');
  await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('usr_01.txt');
  await ex(page, 'only');

  await ex(page, 'e ~/x.lua');
  await keys(page, 'i', 'local x = 1', 'Escape');
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('lua');
  // Treesitter's Lua parser ships with Neovim.
  await expect
    .poll(() => tryLua(page, 'local ok, p = pcall(vim.treesitter.get_parser, 0, "lua") return ok and p ~= nil'))
    .toBe(true);
  await idleNormal(page);
  expect(await errorMessages(page)).toEqual([]);
});

test('process shims: rg, fd and git run without hanging, others fail cleanly', async ({ page }) => {
  await openEditor(page);
  await lua(page, `
    local dir = vim.fn.expand('~/proj')
    vim.fn.mkdir(dir .. '/sub', 'p')
    vim.fn.writefile({ 'alpha', 'needle here' }, dir .. '/a.txt')
    vim.fn.writefile({ 'needle again' }, dir .. '/sub/b.md')
  `);

  const rg = await lua<{ code: number; stdout: string }>(page, `
    local r = vim.system({ 'rg', '--no-heading', '-n', 'needle', vim.fn.expand('~/proj') }, { text = true }):wait()
    return { code = r.code, stdout = r.stdout }
  `, [], 10_000);
  expect(rg.code).toBe(0);
  expect(rg.stdout).toContain('a.txt:2:needle here');
  expect(rg.stdout).toContain('b.md:1:needle again');

  const fd = await lua<string[]>(page, `
    return vim.fn.systemlist({ 'fd', '--type', 'f', '--extension', 'md', '.', vim.fn.expand('~/proj') })
  `, [], 10_000);
  expect(fd.map((l) => l.replace(/\\/g, '/'))).toEqual([expect.stringMatching(/sub\/b\.md$/)]);

  const git = await lua<{ code: number }>(page, `
    local r = vim.system({ 'git', '--version' }, { text = true }):wait()
    return { code = r.code }
  `, [], 10_000);
  expect(git.code).toBe(0);

  // Anything else isn't installed: it must fail (not hang Neovim).
  const other = await lua<{ ok: boolean; code: number | null }>(page, `
    local ok, r = pcall(function() return vim.system({ 'make', '--version' }):wait() end)
    return { ok = ok, code = ok and r.code or vim.NIL }
  `, [], 10_000);
  expect(other.ok && other.code === 0).toBe(false);
  expect(await lua(page, "return vim.fn.executable('make')")).toBe(0);
});

test('async libuv calls and vim.wait work (no thread pool in wasm)', async ({ page }) => {
  await openEditor(page);
  const res = await lua<{ stat: boolean; waited: boolean; elapsed: number }>(page, `
    local path = vim.fn.expand('~/async.txt')
    vim.fn.writefile({ 'x' }, path)
    local got
    vim.uv.fs_stat(path, function(err, st) got = (err == nil and st ~= nil) end)
    local waited = vim.wait(2000, function() return got ~= nil end, 10)
    local t0 = vim.uv.hrtime()
    vim.wait(50)
    local elapsed = (vim.uv.hrtime() - t0) / 1e6
    return { stat = got == true, waited = waited, elapsed = elapsed }
  `, [], 10_000);
  expect(res.waited).toBe(true);
  expect(res.stat).toBe(true);
  expect(res.elapsed).toBeGreaterThanOrEqual(40);
  expect(res.elapsed).toBeLessThan(2000);
});

// The keys hint is about Ctrl+W/T/N, which browsers only keep on Windows/Linux: on Apple platforms they use Cmd.
for (const [name, platform, userAgentData, shown] of [
  ['Windows', 'Win32', { platform: 'Windows' }, true],
  ['macOS', 'MacIntel', { platform: 'macOS' }, false],
] as const) {
  test(`the browser-keeps-Ctrl+W hint is ${shown ? 'shown' : 'not shown'} on ${name}`, async ({ page }) => {
    await page.addInitScript(([p, uad]) => {
      Object.defineProperty(navigator, 'platform', { get: () => p });
      Object.defineProperty(navigator, 'userAgentData', { get: () => uad });
    }, [platform, userAgentData] as const);
    await openEditor(page);
    await idleNormal(page);
    const reserved = await page.evaluate(() => (window as any).editor.shortcuts.reservedKeysLost);
    expect(reserved).toBe(shown);
    const banner = page.getByText('keeps Ctrl+W, Ctrl+T and Ctrl+N for itself');
    if (shown) await expect(banner).toBeVisible();
    else await expect(banner).toHaveCount(0);
  });
}

test('after :q, "Close" is offered only where the page can close the tab, and closes it', async ({ page, context, baseURL }) => {
  // A tab with history before the app (here about:blank) can't be closed by the page: no "Close".
  await openEditor(page);
  await keys(page, ':q', 'Enter');
  const card = page.locator('.exit-card');
  await expect(card.getByRole('button', { name: 'Start again' })).toBeVisible();
  expect(await card.locator('.exit-actions button').evaluateAll((bs) => bs.map((b) => b.firstChild?.textContent))).toEqual(['Resume session', 'Start again', 'Start in safe mode', 'Go to homepage']);
  await page.goto('about:blank'); // gives up the profile for the next page

  // A tab a script opened can be closed: "Close" is below "Start again", j moves there, Enter runs it.
  const popupPromise = context.waitForEvent('page');
  await page.evaluate((url) => window.open(url), baseURL!);
  const popup = await popupPromise;
  await waitForNeovim(popup);
  await keys(popup, ':q', 'Enter');
  const popupCard = popup.locator('.exit-card');
  await expect(popupCard.getByRole('button', { name: 'Close' })).toBeVisible();
  expect(await popupCard.locator('.exit-actions button').evaluateAll((bs) => bs.map((b) => b.firstChild?.textContent)))
    .toEqual(['Resume session', 'Start again', 'Close', 'Start in safe mode', 'Go to homepage']);
  const closed = popup.waitForEvent('close');
  await popup.keyboard.press('j');
  await popup.keyboard.press('j');
  // The tab can close before the key's release is sent.
  await popup.keyboard.press('Enter').catch(() => {});
  await closed;
});

test.describe(':VimOnlineOpen without the File System Access API', () => {
  const SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  for (const safari of [false, true]) {
    test(safari ? 'Safari: opens the picker from a button' : 'Firefox: opens the picker right away', async ({ page }) => {
      // The command reaches the page over RPC, outside the keypress: Safari only opens a file
      // input from a click, so there the page asks for one first.
      await page.addInitScript((ua) => {
        delete (window as any).showOpenFilePicker;
        if (ua) Object.defineProperty(navigator, 'userAgent', { get: () => ua });
      }, safari ? SAFARI_UA : '');
      await openEditor(page);
      const chooser = page.waitForEvent('filechooser');
      await ex(page, 'VimOnlineOpen');
      if (safari) await page.getByRole('button', { name: 'Choose files…' }).click();
      else await expect(page.getByRole('dialog')).toHaveCount(0);
      await (await chooser).setFiles({ name: 'picked.txt', mimeType: 'text/plain', buffer: Buffer.from('from disk\n') });
      await expect.poll(() => tryLua(page, "return vim.fn.expand('%:t')")).toBe('picked.txt');
      expect(await bufferLines(page)).toEqual(['from disk']);
      // It's a copy: say so on opening, and again on the first :w.
      await screenContains(page, "picked.txt is a copy in the browser: :w won't change the original");
      await keys(page, 'A', ' edited', 'Escape');
      await ex(page, 'w');
      await screenContains(page, "Saved the browser's copy, not the original");
    });
  }
});
