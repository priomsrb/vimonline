// / shows the about page or the editor (src/about/start-page.ts, index.html's inline script).
import { expect, test, type Page } from '@playwright/test';
import { ex, keys, tryLua, waitForNeovim } from '../helpers';

// A browser that has never chosen "Always start the editor" (playwright.config.ts sets it for every other test).
test.use({ storageState: { cookies: [], origins: [] } });

const heading = (page: Page) => page.locator('h1');
const shownPage = (page: Page) => page.evaluate(() => document.documentElement.dataset.page);

test('/ shows the about page; "Open the editor" starts it at /, a reload stays, Back returns', async ({ page }) => {
  await page.goto('/');
  await expect(heading(page)).toHaveText('Use Vim, online');
  // First visit: nothing to make "always" yet.
  await expect(page.locator('.always')).toBeHidden();

  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');

  await page.reload();
  await waitForNeovim(page);

  await page.goBack();
  await expect(heading(page)).toHaveText('Use Vim, online');
  // The editor has been used now: the checkbox is offered, unticked.
  await expect(page.locator('#always')).not.toBeChecked();
  await expect(page.locator('.always')).toBeVisible();

  await page.goForward();
  await waitForNeovim(page);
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
  await expect(heading(page)).toHaveText('Use Vim, online');
});

test('"Open the editor" on /about goes to the editor at /, and Back to /about', async ({ page }) => {
  await page.goto('/about');
  await page.getByRole('link', { name: 'Open the editor', exact: true }).click();
  await waitForNeovim(page);
  expect(new URL(page.url()).pathname).toBe('/');
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe('/about');
  await expect(heading(page)).toHaveText('Use Vim, online');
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
  await page.locator('.exit-card').getByRole('button', { name: 'About Vim Online' }).click();
  await page.waitForURL('**/about');
  await expect(heading(page)).toHaveText('Use Vim, online');
});
