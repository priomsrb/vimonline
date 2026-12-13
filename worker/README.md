# Refs Worker

A Cloudflare Worker that tells Vim Online which commit each branch and tag of a public GitHub
repository points at, like `git ls-remote`.

The page downloads plugins straight from GitHub. Finding a branch's commit needs GitHub's API, which
allows 60 requests an hour without a token; one large config uses that up. Once it's gone, branches
can only be listed through jsDelivr, whose copy can be months old. GitHub's git endpoints don't count
against the API, but browsers can't read them (no CORS). This Worker reads them for the page.

```
GET /v1/github/folke/lazy.nvim
→ { "head": "main", "branches": { "main": "306a055…" }, "tags": { "stable": "85c7ff3…" } }
```

```
GET /v1/github/folke/lazy.nvim/tar/306a055…   (a full commit id)
→ GitHub's .tar.gz of that commit, from codeload.github.com, streamed through unchanged
```

- One git protocol v2 `ls-refs` request per lookup, for `HEAD`, branches and tags only. No token.
- Answers are cached for 5 minutes at Cloudflare's edge (browsers: 1 minute). Archives are cached for
  good (a commit never changes), at the edge and in the browser.
- Only github.com, only GET, names checked against GitHub's rules, archives only by full commit id;
  10 s timeout and 4 MB cap for refs, 60 s and 100 MB for archives.
- Nothing is stored. It sees which public repositories are looked up, and the caller's IP.
- It isn't a GitHub download proxy for anyone: each IP address gets 500 requests a minute (`LIMITER`,
  Cloudflare's rate limiting binding), and it only answers its own site. Vim Online serves it from the site's
  Worker at `/api/refs` (`src/site.ts`, the root `wrangler.toml`), for same-origin fetches only
  (`Sec-Fetch-Site`); deployed on its own (`wrangler.toml` here), it answers the origins in
  `ALLOWED_ORIGINS`. A refusal is a 403 or 429; the page then downloads files one by one. Locally
  (`npm run dev`, `refs:dev`) neither applies.

The page uses it only when built with `VITE_GIT_REFS_URL` (`npm run dev` sets it, see below): refs
once GitHub's API limit is used up, archives for every plugin install. Any failure falls back to
downloading files one by one; after three failed archives in a row it stops asking.

Costs: Workers aren't billed for bandwidth, only requests (about 60 for a 30-plugin config). The free
plan's 100,000 requests a day fail rather than bill once used up, and the page falls back.

## Develop

```sh
npm run refs:test            # unit tests; LIVE=1 also asks the real GitHub
npm run dev                  # the app, with this Worker served at /api/refs (no edge cache)
npm run refs:dev             # the Worker alone on http://localhost:8787
```

`npm run dev` points the app at its own `/api/refs` unless `VITE_GIT_REFS_URL` is set (e.g. to a
deployed Worker).

## Deploy

Vim Online's own site deploys it as part of the site (`npm run deploy`, [docs/deploy.md](../docs/deploy.md)).

For a copy of the site on a static host that can't run a Worker, deploy it on its own: put your site's origin
in `ALLOWED_ORIGINS` (wrangler.toml here), then

```sh
cd worker
npx wrangler login
npx wrangler deploy          # → https://vimonline-refs.<account>.workers.dev
```

and build the site with `VITE_GIT_REFS_URL=https://vimonline-refs.<account>.workers.dev npm run build`. On the
paid plan, also turn on usage notifications (there's no hard spending cap).
