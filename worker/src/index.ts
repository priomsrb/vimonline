// VimAnywhere's git refs lookup: which commit each branch and tag of a public GitHub repository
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
// Tags are peeled to the commit they point at. Errors: { "error": "…" } with 400, 404, 405, 502.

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

function json(status: number, data: unknown, maxAge = 0): Response {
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
        'User-Agent': 'git/2.47.0 (vimanywhere-refs)',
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

/** Route a request; `cache` is the edge cache (absent when run outside Cloudflare). */
export async function handle(request: Request, cache?: Cache, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'GET') return json(405, { error: 'only GET' });
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/v1\/github\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m) return json(404, { error: 'use /v1/github/<owner>/<repo>' });
  const [owner, repo] = [m[1], m[2]];
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') {
    return json(400, { error: 'not a GitHub repository name' });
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

export default {
  async fetch(request: Request): Promise<Response> {
    return handle(request, (caches as unknown as { default: Cache }).default);
  },
};
