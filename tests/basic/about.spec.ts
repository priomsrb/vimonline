// / shows the about page or the editor (src/about/start-page.ts, index.html's inline script).
import { expect, test, type Page } from '@playwright/test';
import { ex, keys, tryLua, waitForNeovim } from '../helpers';

// A browser that has never chosen "Always start the editor" (playwright.config.ts sets it for every other test).
test.use({ storageState: { cookies: [], origins: [] } });

const heading = (page: Page) => page.locator('h1');
const shownPage = (page: Page) => page.evaluate(() => document.documentElement.dataset.page);

test('/ shows the about page; "Open the editor" starts it at /, a reload stays, Back returns', async ({ page }) => {
  await page.goto('/');
  await expect(heading(page)).toContainText('Use Vim, online');
  // First visit: nothing to make "always" yet.
  await expect(page.locator('.always')).toBeHidden();

  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');

  await page.reload();
  await waitForNeovim(page);

  await page.goBack();
  await expect(heading(page)).toContainText('Use Vim, online');
  // The editor has been used now: the checkbox is offered, unticked.
  await expect(page.locator('#always')).not.toBeChecked();
  await expect(page.locator('.always')).toBeVisible();

  await page.goForward();
  await waitForNeovim(page);
});

test('"Try the Vim tutorial" opens the editor with :Tutor at /, a reload stays, Back returns', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Try the Vim tutorial' }).click();
  await waitForNeovim(page);
  await expect.poll(() => tryLua(page, 'return vim.bo.filetype')).toBe('tutor');
  // ?tutor is gone from the address, so a reload resumes the session instead of opening another tutorial.
  expect(new URL(page.url()).search).toBe('');

  // Let the session save that follows opening a file (300 ms) record the tutor window.
  await page.waitForTimeout(1000);
  await page.reload();
  await waitForNeovim(page);
  await expect.poll(() => tryLua(page, 'return #vim.tbl_filter(function(b) return vim.bo[b].filetype == "tutor" end, vim.api.nvim_list_bufs())')).toBe(1);

  await page.goBack();
  await expect(heading(page)).toContainText('Use Vim, online');
});

test('"Always start the editor" makes / open the editor; /about still shows the page to untick it', async ({ page }) => {
  await page.goto('/about');
  await page.evaluate(() => localStorage.setItem('vimonline.editorOpened', '1'));
  await page.reload();
  await page.locator('#always').check();

  await page.goto('/');
  await waitForNeovim(page);

  await page.goto('/about');
  await expect(page.locator('#always')).toBeChecked();
  await page.locator('#always').uncheck();
  await page.goto('/');
  await expect(heading(page)).toContainText('Use Vim, online');
});

test('"Open the editor" on /about goes to the editor at /, and Back to /about', async ({ page }) => {
  await page.goto('/about');
  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe('/about');
  await expect(heading(page)).toContainText('Use Vim, online');
});

test('a file dropped on the about page opens in the editor, and Back returns to the about page', async ({ page }) => {
  await page.goto('/');
  await expect(heading(page)).toContainText('Use Vim, online');
  // A synthetic drop has no disk handle: the file is copied in, as in Firefox and Safari.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped on the about page\n'], 'dropped.txt', { type: 'text/plain' }));
    (window as unknown as { dropped: DataTransfer }).dropped = dt;
    window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
  });
  await expect(page.getByText('Drop files or folders to edit them')).toBeVisible();
  await page.evaluate(() => {
    const dt = (window as unknown as { dropped: DataTransfer }).dropped;
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');
  await expect.poll(() => tryLua<string>(page, "return vim.fn.expand('%:t') .. ':' .. vim.fn.getline(1)"), { timeout: 10_000 })
    .toBe('dropped.txt:dropped on the about page');

  // Taken once: nothing is left to open on the next load.
  expect(await page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('vimonline@.dropped');
    req.onsuccess = () => {
      const get = req.result.transaction('items').objectStore('items').count();
      get.onsuccess = () => { req.result.close(); resolve(get.result); };
    };
    req.onerror = () => reject(req.error);
  }))).toBe(0);

  await page.goBack();
  await expect(heading(page)).toContainText('Use Vim, online');
});

test('a disk file dropped on the about page stays linked in the editor: :w writes back', async ({ page }) => {
  await page.goto('/');
  // A real drop can't be scripted; an OPFS handle takes the same path (what the about page keeps for a drop).
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('on-disk.txt', { create: true });
    const w = await handle.createWritable();
    await w.write('from disk\n');
    await w.close();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('vimonline@.dropped', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('items');
      req.onsuccess = () => {
        const tx = req.result.transaction('items', 'readwrite');
        tx.objectStore('items').put({ items: [{ kind: 'handle', handle }], at: Date.now() }, 'drop');
        tx.oncomplete = () => { req.result.close(); resolve(); };
      };
      req.onerror = () => reject(req.error);
    });
  });
  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  await expect.poll(() => tryLua<string>(page, "return vim.fn.expand('%:p') .. ':' .. vim.fn.getline(1)"), { timeout: 10_000 })
    .toMatch(/^\/disk\/.*on-disk\.txt:from disk$/);

  await ex(page, 'call setline(1, "changed") | w');
  await expect.poll(() => page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    return (await (await root.getFileHandle('on-disk.txt')).getFile()).text();
  })).toBe('changed\n');
});

test(':VimOnlineConfigImport in the features opens the import dialog there; the editor starts with that config', async ({ page }) => {
  // An earlier config, which the imported one replaces (kept as a backup).
  await page.goto('/about');
  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  await ex(page, "call mkdir(expand('~/.config/nvim'), 'p') | call writefile(['vim.g.old = 1'], expand('~/.config/nvim/init.lua'))");
  await page.waitForTimeout(500); // stored in IndexedDB (HomeStore batches for 50 ms)

  await page.goto('/about');
  await page.getByRole('link', { name: ':VimOnlineConfigImport' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import your config' });
  await expect(dialog).toBeVisible();
  // The about page's own keys (j scrolls, : opens its command line) leave the dialog alone.
  const box = page.locator('.import-paste');
  await box.focus();
  await page.keyboard.type('vim.g.imported = "about page"');
  await expect(box).toHaveValue('vim.g.imported = "about page"');
  await expect(page.locator('#cmd')).not.toHaveClass(/open/);
  await dialog.getByRole('button', { name: 'Continue' }).click();

  // No confirmation and no restart: the config loads as the editor starts.
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');
  await expect.poll(() => tryLua(page, 'return vim.g.imported'), { timeout: 10_000 }).toBe('about page');
  expect(await tryLua(page, 'return vim.g.old')).toBeNull();
  expect(await tryLua(page, `return vim.fn.readfile(vim.fn.glob('~/.config/nvim.backup-*/init.lua'))`)).toEqual(['vim.g.old = 1']);

  // Stored: a reload starts with it too, and nothing is installed twice.
  await page.reload();
  await waitForNeovim(page);
  await expect.poll(() => tryLua(page, 'return vim.g.imported')).toBe('about page');
  expect(await tryLua(page, `return #vim.fn.glob('~/.config/nvim.backup-*', false, true)`)).toBe(1);
});

test('a slow :VimOnlineConfigImport link shows it is loading; a failed load says so, and a later click tries again', async ({ page }) => {
  await page.goto('/about');
  const link = page.getByRole('link', { name: ':VimOnlineConfigImport' });
  const msg = page.locator('#msg');

  // The dialog's code (a module of its own in dev, a chunk in a build) can't load.
  await page.route(/import-ui/, (route) => route.abort());
  await link.click();
  await expect(msg).toHaveText(/^Could not import the config/);
  await expect(msg).toHaveClass(/error/);

  // Slow: the link is busy until the dialog is up.
  await page.unroute(/import-ui/);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route(/import-ui/, async (route) => { await held; await route.continue(); });
  await link.click();
  await expect(msg).toBeEmpty(); // the error from before is gone
  await expect(link).toHaveAttribute('aria-busy', 'true');
  expect(await page.evaluate(() => document.documentElement.classList.contains('busy'))).toBe(true);
  release();
  await expect(page.getByRole('dialog', { name: 'Import your config' })).toBeVisible();
  await expect(msg).toBeEmpty();
  await expect(link).not.toHaveAttribute('aria-busy');
});

test('?fresh and a config from GitHub open the editor directly', async ({ page }) => {
  // No GitHub here: only whether the page chose the editor matters.
  await page.route((url) => url.hostname !== 'localhost', (route) => route.abort());
  await page.goto('/?fresh');
  expect(await shownPage(page)).toBe('editor');
  await page.goto('/someone/their-config');
  expect(await shownPage(page)).toBe('editor');
});

test('"Back to my config" from a config tried from GitHub opens the editor at /, not the about page', async ({ page }) => {
  // No GitHub here: the config fails to load, and that hint offers "Back to my config" too.
  await page.route((url) => url.hostname !== 'localhost', (route) => route.abort());
  await page.goto('/someone/their-config');
  await page.getByRole('button', { name: 'Back to my config' }).click();
  await page.waitForURL((u) => u.pathname === '/');
  await waitForNeovim(page);
  expect(await shownPage(page)).toBe('editor');
});

test("g:vimonline_start_page sets what / opens, and the screen after :q links to the about page", async ({ page }) => {
  await page.goto('/about');
  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);

  await ex(page, "let g:vimonline_start_page = 'editor'");
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vimonline.startPage'))).toBe('editor');
  await ex(page, "let g:vimonline_start_page = 'about'");
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vimonline.startPage'))).toBe('about');
  expect(await tryLua(page, 'return 1')).toBe(1);

  await keys(page, ':q', 'Enter');
  await page.locator('.exit-card').getByRole('button', { name: 'Go to homepage' }).click();
  await page.waitForURL('**/about');
  await expect(heading(page)).toContainText('Use Vim, online');
});
