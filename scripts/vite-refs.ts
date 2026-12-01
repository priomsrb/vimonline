// `npm run dev` serves the refs Worker (worker/) itself at /__refs, and points the app at it unless
// VITE_GIT_REFS_URL says otherwise, so local runs get exact branches and one-download plugins
// without deploying anything. Same origin, so no CORS. No edge cache: archives are cached by the
// browser (they're immutable). Builds are unaffected: they use VITE_GIT_REFS_URL or nothing.

import type { Plugin } from 'vite';
import { handle } from '../worker/src/index.ts';

const LOCAL_REFS_PATH = '/__refs';

export function localRefsWorker(): Plugin {
  return {
    name: 'vimanywhere-local-refs',
    apply: 'serve',
    config() {
      if (process.env.VITE_GIT_REFS_URL) return;
      return { define: { 'import.meta.env.VITE_GIT_REFS_URL': JSON.stringify(LOCAL_REFS_PATH) } };
    },
    configureServer(server) {
      server.middlewares.use(LOCAL_REFS_PATH, (req, res) => {
        handle(new Request(`http://localhost${req.url ?? '/'}`, { method: req.method }))
          .then(async (response) => {
            res.writeHead(response.status, Object.fromEntries(response.headers));
            res.end(Buffer.from(await response.arrayBuffer()));
          })
          .catch((e: unknown) => {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end(String(e));
          });
      });
    },
  };
}
