// `npm run dev` serves Neovim's official wasm build exactly as downloaded (.nvim/: nvim.js, nvim.wasm,
// nvim.data) at /__nvim-stock/, for the ?bare page (src/bare.ts), which runs it without any of Vim
// Online's changes to compare against. Dev only: builds ship the repackaged public/nvim/ instead.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

const STOCK_PATH = '/__nvim-stock';
const FILES: Record<string, string> = {
  'nvim.js': 'text/javascript',
  'nvim.wasm': 'application/wasm',
  'nvim.data': 'application/octet-stream',
};

export function stockNvim(): Plugin {
  return {
    name: 'vimonline-stock-nvim',
    apply: 'serve',
    configureServer(server) {
      const dir = join(server.config.root, '.nvim');
      server.middlewares.use(STOCK_PATH, (req, res, next) => {
        const name = (req.url ?? '/').split('?')[0].replace(/^\//, '');
        const file = join(dir, name);
        if (!(name in FILES) || !existsSync(file)) return next();
        res.writeHead(200, {
          'Content-Type': FILES[name],
          'Content-Length': statSync(file).size,
          'Cache-Control': 'no-cache',
        });
        createReadStream(file).pipe(res);
      });
    },
  };
}
