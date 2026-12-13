// Tests for the refs Worker. Run: node --experimental-strip-types --test worker/test.ts
// Set LIVE=1 to also ask the real GitHub.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guard, handle, LS_REFS_REQUEST, parseLsRefs } from './src/index.ts';
import { site } from './src/site.ts';

const pkt = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const SAMPLE =
  pkt(`${A} HEAD symref-target:refs/heads/main\n`) +
  pkt(`${A} refs/heads/main\n`) +
  pkt(`${B} refs/heads/feature/x\n`) +
  pkt(`${B} refs/tags/v1.0\n`) +
  pkt(`${C} refs/tags/stable peeled:${A}\n`) +
  '0000';

test('the request is valid pkt-lines ending in a flush', () => {
  assert.match(LS_REFS_REQUEST, /^0014command=ls-refs\n/);
  assert.ok(LS_REFS_REQUEST.endsWith('0000'));
  assert.ok(LS_REFS_REQUEST.includes('ref-prefix refs/tags/'));
});

test('parses HEAD, branches and peeled tags', () => {
  assert.deepEqual(parseLsRefs(SAMPLE), {
    head: 'main',
    branches: { main: A, 'feature/x': B },
    tags: { 'v1.0': B, stable: A },
  });
});

test('a detached HEAD has no default branch', () => {
  assert.equal(parseLsRefs(pkt(`${A} HEAD\n`) + '0000').head, null);
});

test('rejects garbage', () => {
  assert.throws(() => parseLsRefs('zzzz'));
});

function fakeGitHub(status: number, body = '') {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(body, { status });
  }) as typeof fetch;
  return { impl, calls };
}

const get = (path: string, method = 'GET') => new Request(`https://refs.example${path}`, { method });

test('answers with refs, CORS and caching headers', async () => {
  const gh = fakeGitHub(200, SAMPLE);
  const res = await handle(get('/v1/github/folke/lazy.nvim'), undefined, gh.impl);
  assert.equal(res.status, 200);
  assert.deepEqual(gh.calls, ['https://github.com/folke/lazy.nvim.git/git-upload-pack']);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.match(res.headers.get('cache-control') ?? '', /max-age=60/);
  assert.equal((await res.json()).head, 'main');
});

test('a .git suffix is accepted', async () => {
  const gh = fakeGitHub(200, SAMPLE);
  assert.equal((await handle(get('/v1/github/folke/lazy.nvim.git'), undefined, gh.impl)).status, 200);
  assert.deepEqual(gh.calls, ['https://github.com/folke/lazy.nvim.git/git-upload-pack']);
});

test("GitHub's 401 for a missing repository becomes 404", async () => {
  const res = await handle(get('/v1/github/nobody/nothing'), undefined, fakeGitHub(401, 'Repository not found.').impl);
  assert.equal(res.status, 404);
});

test('other GitHub failures become 502', async () => {
  assert.equal((await handle(get('/v1/github/a/b'), undefined, fakeGitHub(500).impl)).status, 502);
});

test('only GitHub names, only GET, only /v1/github', async () => {
  const gh = fakeGitHub(200, SAMPLE);
  assert.equal((await handle(get('/v1/github/bad_owner!/x'), undefined, gh.impl)).status, 400);
  assert.equal((await handle(get('/v1/github/a/b c'), undefined, gh.impl)).status, 400);
  // URLs collapse '..' before the Worker sees them.
  assert.equal((await handle(get('/v1/github/a/..'), undefined, gh.impl)).status, 404);
  assert.equal((await handle(get('/v1/gitlab/a/b'), undefined, gh.impl)).status, 404);
  assert.equal((await handle(get('/v1/github/a/b/c'), undefined, gh.impl)).status, 404);
  assert.equal((await handle(get('/v1/github/a/b', 'POST'), undefined, gh.impl)).status, 405);
  assert.equal((await handle(get('/v1/github/a/b', 'OPTIONS'), undefined, gh.impl)).status, 204);
  assert.deepEqual(gh.calls, []);
});

test('uses and fills the edge cache', async () => {
  const store = new Map<string, Response>();
  const cache = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => { store.set(r.url, res); },
  } as unknown as Cache;
  const gh = fakeGitHub(200, SAMPLE);
  await handle(get('/v1/github/Folke/Lazy.nvim'), cache, gh.impl);
  const again = await handle(get('/v1/github/folke/lazy.nvim?x=1'), cache, gh.impl);
  assert.equal(gh.calls.length, 1);
  assert.equal(again.status, 200);
  assert.match(again.headers.get('cache-control') ?? '', /s-maxage=300/);
});

test('archives: streamed from codeload, cached for good', async () => {
  const store = new Map<string, Response>();
  const cache = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => { store.set(r.url, new Response(await res.arrayBuffer(), res)); },
  } as unknown as Cache;
  const pending: Promise<unknown>[] = [];
  const gh = fakeGitHub(200, 'tarball');
  const res = await handle(get(`/v1/github/folke/Lazy.nvim/tar/${A}`), cache, gh.impl, (p) => pending.push(p));
  assert.deepEqual(gh.calls, [`https://codeload.github.com/folke/Lazy.nvim/tar.gz/${A}`]);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'tarball');
  assert.match(res.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  await Promise.all(pending);
  const again = await handle(get(`/v1/github/folke/lazy.nvim/tar/${A}`), cache, gh.impl);
  assert.equal(await again.text(), 'tarball');
  assert.equal(gh.calls.length, 1);
});

test('archives: only full commit ids; 404 passes through, other failures are 502', async () => {
  const gh = fakeGitHub(200);
  assert.equal((await handle(get('/v1/github/a/b/tar/main'), undefined, gh.impl)).status, 400);
  assert.equal((await handle(get('/v1/github/a/b/tar/abc123'), undefined, gh.impl)).status, 400);
  assert.equal((await handle(get(`/v1/github/a/b/tar/${A.toUpperCase()}`), undefined, gh.impl)).status, 400);
  assert.deepEqual(gh.calls, []);
  assert.equal((await handle(get(`/v1/github/a/b/tar/${A}`), undefined, fakeGitHub(404).impl)).status, 404);
  assert.equal((await handle(get(`/v1/github/a/b/tar/${A}`), undefined, fakeGitHub(500).impl)).status, 502);
});

test('guard: only allowed origins, wildcards in host names and ports', async () => {
  const env = { ALLOWED_ORIGINS: 'https://usevim.online, https://*-vimonline.acct.workers.dev http://localhost:*' };
  const from = (origin?: string) => new Request('https://refs.example/v1/github/a/b', { headers: origin ? { Origin: origin } : {} });
  assert.equal(await guard(from('https://usevim.online'), env), null);
  assert.equal(await guard(from('https://1a2b3c-vimonline.acct.workers.dev'), env), null);
  assert.equal(await guard(from('http://localhost:4173'), env), null);
  for (const bad of [undefined, 'https://evil.example', 'https://usevim.online.evil.example', 'http://usevim.online',
    'https://x-vimonline.other.workers.dev', 'https://a.b-vimonline.acct.workers.dev', 'http://localhost:4173.evil.example']) {
    const res = await guard(from(bad), env);
    assert.equal(res?.status, 403, String(bad));
    assert.equal(res?.headers.get('Access-Control-Allow-Origin'), '*');
  }
  assert.equal(await guard(from(), {}), null, 'no ALLOWED_ORIGINS: open');
});

test('guard: the rate limit is per IP address and answers 429', async () => {
  const keys: string[] = [];
  const env = { LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: keys.length < 2 }; } } };
  const req = () => new Request('https://refs.example/v1/github/a/b', { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
  assert.equal(await guard(req(), env), null);
  const res = await guard(req(), env);
  assert.equal(res?.status, 429);
  assert.equal(res?.headers.get('Retry-After'), '60');
  assert.deepEqual(keys, ['203.0.113.7', '203.0.113.7']);
  assert.equal(await guard(new Request('https://refs.example/', { method: 'OPTIONS' }), env), null, 'preflights are free');
});

test('site: /api/refs/* is the refs lookup, for same-origin fetches only, rate-limited', async () => {
  const assets: string[] = [];
  let allow = true;
  const env = {
    ASSETS: { fetch: async (r: Request) => { assets.push(new URL(r.url).pathname); return new Response('file'); } },
    LIMITER: { limit: async () => ({ success: allow }) },
  };
  const req = (path: string, site_ = 'same-origin') =>
    new Request(`https://usevim.online${path}`, { headers: site_ ? { 'Sec-Fetch-Site': site_ } : {} });
  const gh = fakeGitHub(200, SAMPLE);

  const res = await site(req('/api/refs/v1/github/folke/lazy.nvim'), env, undefined, undefined, gh.impl);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).head, 'main');
  assert.deepEqual(gh.calls, ['https://github.com/folke/lazy.nvim.git/git-upload-pack']);

  for (const from of ['cross-site', 'same-site', 'none', '']) {
    assert.equal((await site(req('/api/refs/v1/github/a/b', from), env, undefined, undefined, gh.impl)).status, 403, from);
  }
  allow = false;
  assert.equal((await site(req('/api/refs/v1/github/a/b'), env, undefined, undefined, gh.impl)).status, 429);
  allow = true;
  const unknown = await site(req('/api/other'), env);
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get('content-type') ?? '', /json/);
  assert.equal(gh.calls.length, 1, 'refused requests never reach GitHub');

  assert.equal(await (await site(req('/folke/lazy.nvim', ''), env)).text(), 'file');
  assert.deepEqual(assets, ['/folke/lazy.nvim']);
});

test('live: real GitHub', { skip: !process.env.LIVE }, async () => {
  const res = await handle(get('/v1/github/folke/lazy.nvim'));
  assert.equal(res.status, 200);
  const refs = await res.json();
  assert.equal(refs.head, 'main');
  assert.match(refs.branches.main, /^[0-9a-f]{40}$/);
  assert.match(refs.tags.stable, /^[0-9a-f]{40}$/);
  assert.equal((await handle(get('/v1/github/nobody-here-xyz/nothing'))).status, 404);
  const tar = await handle(get(`/v1/github/folke/lazy.nvim/tar/${refs.tags.stable}`));
  assert.equal(tar.status, 200);
  const bytes = new Uint8Array(await tar.arrayBuffer());
  assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b]); // gzip
});
