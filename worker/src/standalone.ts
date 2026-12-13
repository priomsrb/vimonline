// The refs lookup as a Worker of its own (worker/wrangler.toml). A Worker's main file may only export
// handlers and functions, so this is separate from index.ts.

import { type Env, guard, handle } from './index.ts';

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
    const refused = await guard(request, env);
    if (refused) return refused;
    return handle(request, (caches as unknown as { default: Cache }).default, fetch, (work) => ctx.waitUntil(work));
  },
};
