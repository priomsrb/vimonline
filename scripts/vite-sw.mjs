// Vite plugin: after a build, writes dist/sw.js from src/pwa/sw.js with the list of files to cache.
// Neovim's files (nvim/*) and the rest of the app are versioned separately by content hash, so an
// app update doesn't make every user download Neovim again. Neovim's lazily loaded runtime files
// (nvim/lazy/*) are listed separately: they're cached on use and in the background, not on install.
import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Files never worth caching (the worker itself, checksum stamps, source maps). */
const SKIP = [/^sw\.js$/, /^404\.html$/, /(^|\/)\.[^/]*$/, /\.map$/];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function hashOf(root, files) {
  const h = createHash('sha256');
  for (const f of files) h.update(f).update('\0').update(readFileSync(join(root, f)));
  return h.digest('hex').slice(0, 12);
}

/** @returns {import('vite').Plugin} */
export function serviceWorker({ source }) {
  let outDir = 'dist';
  return {
    name: 'vimanywhere-sw',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      // Hosts like GitHub Pages serve 404.html for unknown paths: make it the app, so /<owner>/<repo>
      // (try a config from GitHub) works on the first visit, before the service worker is installed.
      copyFileSync(join(outDir, 'index.html'), join(outDir, '404.html'));
      const files = walk(outDir)
        .map((p) => relative(outDir, p).split(sep).join('/'))
        .filter((f) => !SKIP.some((re) => re.test(f)))
        .sort();
      const nvim = files.filter((f) => f.startsWith('nvim/'));
      const lazy = nvim.filter((f) => f.startsWith('nvim/lazy/'));
      const app = files.filter((f) => !f.startsWith('nvim/'));
      // The Nerd Font symbols font (src/ui/symbols-font.ts), cached for offline use.
      const fontUrl = readFileSync('src/ui/symbols-font.ts', 'utf8').match(/^export const SYMBOLS_FONT_URL =\s*'([^']+)'/m)?.[1];
      if (!fontUrl) throw new Error('vite-sw: SYMBOLS_FONT_URL not found in src/ui/symbols-font.ts');
      const sw = readFileSync(source, 'utf8')
        .replace('__SYMBOLS_FONT_URL__', JSON.stringify(fontUrl))
        .replace('// @ts-nocheck\n', '')
        .replace('__APP_FILES__', JSON.stringify(app))
        .replace('__NVIM_FILES__', JSON.stringify(nvim.filter((f) => !f.startsWith('nvim/lazy/'))))
        .replace('__NVIM_LAZY_FILES__', JSON.stringify(lazy))
        .replace('__APP_VERSION__', hashOf(outDir, app))
        .replace('__NVIM_VERSION__', hashOf(outDir, nvim));
      writeFileSync(join(outDir, 'sw.js'), sw);
    },
  };
}
