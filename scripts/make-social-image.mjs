// Draws public/social.png, the picture link previews show (og:image in index.html): the top of the about
// page at 1200×630. Run by hand with the dev server up, after the about page's hero changes:
//   node scripts/make-social-image.mjs [http://localhost:5173/about]
import { chromium } from '@playwright/test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.argv[2] ?? 'http://localhost:5173/about';
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'social.png');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, ignoreHTTPSErrors: true });
  await page.goto(url);
  await page.locator('h1').waitFor();
  // A still picture: the cursor shown, and no "Always start the editor" or browser note.
  await page.addStyleTag({ content: 'h1 .cur { animation: none !important; } .always, .browser-note { display: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: out });
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
}
