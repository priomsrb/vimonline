// Vim Online's git refs lookup: which commit each branch and tag of a public GitHub repository
// points at, like `git ls-remote`. A Cloudflare Worker.
//
// The page downloads plugins straight from GitHub, but finding a branch's commit needs GitHub's
// API (60 requests an hour without a token), and the git endpoints that don't count against it
// have no CORS. This asks the git endpoint for the page: one git protocol v2 `ls-refs` request,
// for HEAD, branches and tags only. No token, nothing stored; answers are cached for 5 minutes.
//
//   GET /v1/github/<owner>/<repo>
//   → { "head": "main", "branches": { "main": "<sha>" }, "tags": { "v1.0": "<sha>" } }
//
// Tags are peeled to the commit they point at.
//
//   GET /v1/github/<owner>/<repo>/tar/<full commit id>
//   → GitHub's .tar.gz of that commit (from codeload.github.com, which has no CORS either), passed
//     through unchanged: one download instead of one per file. A commit never changes, so it's
//     cached for good, at the edge and in the browser.
//
// Errors: { "error": "…" } with 400, 403, 404, 405, 429, 502.
//
// Vim Online serves it from the site's own Worker at /api/refs (site.ts, wrangler.toml at the root), for
// pages on the same origin only. Deployed on its own (worker/wrangler.toml, for a copy of the site on a
// static host), it answers the origins in ALLOWED_ORIGINS. Either way each IP address is rate-limited
// (LIMITER), so it isn't a free GitHub download proxy for anyone.

export interface Refs {
  /** The default branch, if HEAD points at one. */
  head: string | null;
  branches: Record<string, string>;
  tags: Record<string, string>;
}

/** GitHub's rules for owner and repository names (a repository can't be '.' or '..'). */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

const CACHE_SECONDS = 300;
const BROWSER_CACHE_SECONDS = 60;
const TIMEOUT_MS = 10_000;
/** Plenty for branches and tags (neovim/neovim: 8 KB); stops runaway responses. */
const MAX_BYTES = 4 << 20;
/** Archives: plugins are well under this (snacks.nvim, with its screenshots: 18 MB). */
const MAX_ARCHIVE_BYTES = 100 << 20;
const ARCHIVE_TIMEOUT_MS = 60_000;
const FOREVER = 'public, max-age=31536000, immutable';

const pktLine = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;

/** The ls-refs request body (git protocol v2). */
export const LS_REFS_REQUEST =
  pktLine('command=ls-refs\n') +
  pktLine('object-format=sha1\n') +
  '0001' +
  pktLine('symrefs\n') +
  pktLine('peel\n') +
  pktLine('ref-prefix HEAD\n') +
  pktLine('ref-prefix refs/heads/\n') +
  pktLine('ref-prefix refs/tags/\n') +
  '0000';

/** Parse an ls-refs response: pkt-lines of `<sha> <ref>[ symref-target:<ref>][ peeled:<sha>]`. */
export function parseLsRefs(body: string): Refs {
  const refs: Refs = { head: null, branches: {}, tags: {} };
  for (let i = 0; i + 4 <= body.length; ) {
    const len = parseInt(body.slice(i, i + 4), 16);
    if (Number.isNaN(len)) throw new Error('malformed ls-refs response');
    if (len < 4) { i += 4; continue; } // flush/delimiter packets
    const line = body.slice(i + 4, i + len).replace(/\n$/, '');
    i += len;
    const [sha, name, ...attrs] = line.split(' ');
    if (!/^[0-9a-f]{40}$/.test(sha) || !name) continue;
    const peeled = attrs.find((a) => a.startsWith('peeled:'))?.slice(7);
    const target = attrs.find((a) => a.startsWith('symref-target:'))?.slice(14);
    if (name === 'HEAD') {
      if (target?.startsWith('refs/heads/')) refs.head = target.slice(11);
    } else if (name.startsWith('refs/heads/')) {
      refs.branches[name.slice(11)] = sha;
    } else if (name.startsWith('refs/tags/')) {
      refs.tags[name.slice(10)] = peeled && /^[0-9a-f]{40}$/.test(peeled) ? peeled : sha;
    }
  }
  return refs;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Max-Age': '86400',
  // The page is cross-origin isolated (COEP require-corp).
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export function json(status: number, data: unknown, maxAge = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    },
  });
}

/** Ask GitHub's git endpoint for a repository's refs. */
export async function lookUp(owner: string, repo: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(`https://github.com/${owner}/${repo}.git/git-upload-pack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-git-upload-pack-request',
        Accept: 'application/x-git-upload-pack-result',
        'Git-Protocol': 'version=2',
        'User-Agent': 'git/2.47.0 (vimonline-refs)',
      },
      body: LS_REFS_REQUEST,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    return json(502, { error: `GitHub didn't answer: ${e instanceof Error ? e.message : String(e)}` });
  }
  // GitHub asks for credentials (401) for repositories that don't exist or are private.
  if (res.status === 401 || res.status === 404) return json(404, { error: `${owner}/${repo} not found on GitHub (or it's private)` }, BROWSER_CACHE_SECONDS);
  if (!res.ok) return json(502, { error: `GitHub answered ${res.status}` });
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) return json(502, { error: 'too many refs' });
  const body = await res.text();
  if (body.length > MAX_BYTES) return json(502, { error: 'too many refs' });
  try {
    return json(200, parseLsRefs(body), BROWSER_CACHE_SECONDS);
  } catch (e) {
    return json(502, { error: e instanceof Error ? e.message : String(e) });
  }
}

/** Errors the stream once more than `max` bytes have gone through. */
function capped(max: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) controller.error(new Error('archive too large'));
      else controller.enqueue(chunk);
    },
  });
}

/** GitHub's .tar.gz of one commit, streamed through. */
export async function archive(owner: string, repo: string, sha: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(`https://codeload.github.com/${owner}/${repo}/tar.gz/${sha}`, {
      headers: { 'User-Agent': 'vimonline-refs' },
      signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
    });
  } catch (e) {
    return json(502, { error: `GitHub didn't answer: ${e instanceof Error ? e.message : String(e)}` });
  }
  if (res.status === 404) return json(404, { error: `${sha} not found in ${owner}/${repo} (or it's private)` });
  if (!res.ok || !res.body) return json(502, { error: `GitHub answered ${res.status}` });
  if (Number(res.headers.get('content-length') ?? 0) > MAX_ARCHIVE_BYTES) return json(502, { error: 'archive too large' });
  return new Response(res.body.pipeThrough(capped(MAX_ARCHIVE_BYTES)), {
    headers: { ...CORS, 'Content-Type': 'application/gzip', 'Cache-Control': FOREVER },
  });
}

/** The Worker's environment (wrangler.toml). */
export interface Env {
  /**
   * Origins allowed to call it, separated by spaces or commas; `*` stands for part of a host name or a
   * port (`https://*-vimonline.example.workers.dev`, `http://localhost:*`). Unset: any origin.
   */
  ALLOWED_ORIGINS?: string;
  /** Cloudflare's rate limiting binding, one key per IP address. Unset: no limit. */
  LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

/** Turn ALLOWED_ORIGINS into patterns. */
export function originPatterns(list: string): RegExp[] {
  return list.split(/[\s,]+/).filter(Boolean).map((o) => new RegExp(
    '^' + o.replace(/\/+$/, '').split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('[A-Za-z0-9-]+') + '$',
  ));
}

/**
 * Refuse callers the deployment doesn't serve: pages on other origins (and anything sending no Origin,
 * which every cross-origin fetch from a browser does), and IP addresses over the limit. The Origin
 * header keeps other sites' pages out; scripts can fake it, so the limit is what bounds them.
 * Returns the response to send instead, or null to go on.
 */
export async function guard(request: Request, env: Env): Promise<Response | null> {
  if (env.ALLOWED_ORIGINS) {
    const origin = request.headers.get('Origin');
    if (!origin || !originPatterns(env.ALLOWED_ORIGINS).some((re) => re.test(origin))) {
      return json(403, { error: 'this refs Worker only answers Vim Online (see worker/README.md to run your own)' });
    }
  }
  return rateLimit(request, env.LIMITER);
}

/** A 429 once this IP address is over the limit (preflights don't count); null to go on. */
export async function rateLimit(request: Request, limiter: Env['LIMITER']): Promise<Response | null> {
  if (!limiter || request.method === 'OPTIONS') return null;
  const key = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if ((await limiter.limit({ key })).success) return null;
  return new Response(JSON.stringify({ error: 'too many requests, try again in a minute' }), {
    status: 429,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60' },
  });
}

/** Keeps work going after the response is sent (the Worker's ctx.waitUntil). */
export type WaitUntil = (work: Promise<unknown>) => void;

/** Route a request; `cache` is the edge cache (absent when run outside Cloudflare). */
export async function handle(
  request: Request,
  cache?: Cache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: WaitUntil,
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'GET') return json(405, { error: 'only GET' });
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/v1\/github\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tar\/([^/]+))?\/?$/);
  if (!m) return json(404, { error: 'use /v1/github/<owner>/<repo>' });
  const [owner, repo, sha] = [m[1], m[2], m[3]];
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') {
    return json(400, { error: 'not a GitHub repository name' });
  }
  if (sha !== undefined) {
    // Only full commit ids: they never change, so every answer can be cached for good.
    if (!/^[0-9a-f]{40}$/.test(sha)) return json(400, { error: 'use a full commit id (40 lowercase hex digits)' });
    const key = new Request(`${url.origin}/v1/github/${owner.toLowerCase()}/${repo.toLowerCase()}/tar/${sha}`);
    const cached = await cache?.match(key);
    if (cached) return cached;
    const res = await archive(owner, repo, sha, fetchImpl);
    if (cache && waitUntil && res.ok) waitUntil(cache.put(key, res.clone()).catch(() => {}));
    return res;
  }

  // One cache entry per repository, whatever the query string or letter case.
  const key = new Request(`${url.origin}/v1/github/${owner.toLowerCase()}/${repo.toLowerCase()}`);
  const cached = await cache?.match(key);
  if (cached) return cached;
  const res = await lookUp(owner, repo, fetchImpl);
  if (cache && (res.status === 200 || res.status === 404)) {
    const stored = new Response(res.clone().body, res);
    // s-maxage is how long the edge keeps it; browsers still get max-age.
    stored.headers.set('Cache-Control', `public, max-age=${BROWSER_CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}`);
    await cache.put(key, stored);
  }
  return res;
}

