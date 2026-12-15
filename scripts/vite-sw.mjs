// Vite plugin: after a build, writes dist/sw.js from src/pwa/sw.js with the list of files to cache.
// Neovim's files (nvim/*) and the rest of the app are versioned separately by content hash, so an
// app update doesn't make every user download Neovim again. Neovim's lazily loaded runtime files
// (nvim/lazy/*) are listed separately: they're cached on use and in the background, not on install.
// The background download is one file, nvim/lazy.pack (all of them together, see setup-nvim.mjs),
// named here with its hash so the service worker can tell it's from the same deploy.
import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Files for crawlers and link previews: served, but not cached, and always fetched (NETWORK_FILES in sw.js). */
const NETWORK = /^(robots\.txt|sitemap\.xml|social\.png)$/;
/** Files never worth caching (the worker itself, NETWORK, host config, checksum stamps, source maps). */
const SKIP = [/^sw\.js$/, NETWORK, /^404\.html$/, /^_headers$/, /(^|\/)\.[^/]*$/, /\.map$/];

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
    name: 'vimonline-sw',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      // Hosts like GitHub Pages serve 404.html for unknown paths: make it the app, so /<owner>/<repo>
      // (try a config from GitHub) works on the first visit, before the service worker is installed.
      copyFileSync(join(outDir, 'index.html'), join(outDir, '404.html'));
      const all = walk(outDir).map((p) => relative(outDir, p).split(sep).join('/')).sort();
      const files = all.filter((f) => !SKIP.some((re) => re.test(f)));
      const nvim = files.filter((f) => f.startsWith('nvim/'));
      const lazy = nvim.filter((f) => f.startsWith('nvim/lazy/'));
      const pack = 'nvim/lazy.pack';
      if (!nvim.includes(pack)) throw new Error(`vite-sw: ${pack} is missing (run npm run setup)`);
      const packBytes = readFileSync(join(outDir, pack));
      const packHash = createHash('sha256').update(packBytes).digest('hex');
      const app = files.filter((f) => !f.startsWith('nvim/'));
      // The Nerd Font symbols font (src/ui/symbols-font.ts), cached for offline use.
      const fontUrl = readFileSync('src/ui/symbols-font.ts', 'utf8').match(/^export const SYMBOLS_FONT_URL =\s*'([^']+)'/m)?.[1];
      if (!fontUrl) throw new Error('vite-sw: SYMBOLS_FONT_URL not found in src/ui/symbols-font.ts');
      const sw = readFileSync(source, 'utf8')
        .replace('__SYMBOLS_FONT_URL__', JSON.stringify(fontUrl))
        .replace('// @ts-nocheck\n', '')
        .replace('__APP_FILES__', JSON.stringify(app))
        .replace('__NETWORK_FILES__', JSON.stringify(all.filter((f) => NETWORK.test(f))))
        .replace('__NVIM_FILES__', JSON.stringify(nvim.filter((f) => !f.startsWith('nvim/lazy/') && f !== pack)))
        .replace('__NVIM_LAZY_FILES__', JSON.stringify(lazy))
        .replace('__NVIM_LAZY_PACK__', JSON.stringify(pack))
        .replace('__NVIM_LAZY_PACK_SHA256__', JSON.stringify(packHash))
        .replace('__NVIM_LAZY_PACK_SIZE__', String(packBytes.length))
        .replace('__APP_VERSION__', hashOf(outDir, app))
        .replace('__NVIM_VERSION__', hashOf(outDir, nvim));
      writeFileSync(join(outDir, 'sw.js'), sw);
    },
  };
}
