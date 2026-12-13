// `npm run dev` serves the refs lookup (worker/) itself at /api/refs, the path the deployed site's Worker
// uses (worker/src/site.ts), and points the app at it unless VITE_GIT_REFS_URL says otherwise, so local runs
// get exact branches and one-download plugins without deploying anything. `npm run preview` serves it too,
// for builds made with VITE_GIT_REFS_URL=/api/refs (as `npm run deploy` makes them). No edge cache, no
// same-origin check or rate limit. Builds are unaffected: they use VITE_GIT_REFS_URL or nothing.

import type { Connect, Plugin } from 'vite';
import { handle } from '../worker/src/index.ts';

const LOCAL_REFS_PATH = '/api/refs';

const serveRefs: Connect.NextHandleFunction = (req, res) => {
  handle(new Request(`http://localhost${req.url ?? '/'}`, { method: req.method }))
    .then(async (response) => {
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    })
    .catch((e: unknown) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(String(e));
    });
};

export function localRefsWorker(): Plugin {
  return {
    name: 'vimonline-local-refs',
    apply: 'serve',
    config() {
      if (process.env.VITE_GIT_REFS_URL) return;
      return { define: { 'import.meta.env.VITE_GIT_REFS_URL': JSON.stringify(LOCAL_REFS_PATH) } };
    },
    configureServer(server) {
      server.middlewares.use(LOCAL_REFS_PATH, serveRefs);
    },
    configurePreviewServer(server) {
      server.middlewares.use(LOCAL_REFS_PATH, serveRefs);
    },
  };
}
