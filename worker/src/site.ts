// The site's Worker (wrangler.toml at the root). Static files never reach it: Cloudflare serves them from
// dist/ (run_worker_first sends only /api/* here). /api/refs/* is the refs lookup (index.ts) for the
// site's own pages: same origin, so previews and the live site each use their own, with no CORS.

import { type Env, handle, json, rateLimit, type WaitUntil } from './index.ts';

/** Only functions and handlers may be exported from a Worker's main file, so this one isn't. */
const REFS_PATH = '/api/refs';

export interface SiteEnv extends Env {
  /** The static files (wrangler.toml [assets]). */
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export async function site(
  request: Request,
  env: SiteEnv,
  cache?: Cache,
  waitUntil?: WaitUntil,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === REFS_PATH || url.pathname.startsWith(REFS_PATH + '/')) {
    // Browsers send Sec-Fetch-Site with every fetch: this keeps other sites' pages out. Scripts can fake
    // it, which the rate limit is for.
    if (request.headers.get('Sec-Fetch-Site') !== 'same-origin') {
      return json(403, { error: "only for this site's pages (see worker/README.md to run your own)" });
    }
    const limited = await rateLimit(request, env.LIMITER);
    if (limited) return limited;
    url.pathname = url.pathname.slice(REFS_PATH.length) || '/';
    return handle(new Request(url, request), cache, fetchImpl, waitUntil);
  }
  if (url.pathname.startsWith('/api/')) return json(404, { error: 'no such API' });
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: SiteEnv, ctx: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
    return site(request, env, (caches as unknown as { default: Cache }).default, (work) => ctx.waitUntil(work));
  },
};
