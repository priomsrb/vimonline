# Refs Worker

A Cloudflare Worker that tells VimAnywhere which commit each branch and tag of a public GitHub
repository points at, like `git ls-remote`.

The page downloads plugins straight from GitHub. Finding a branch's commit needs GitHub's API, which
allows 60 requests an hour without a token; one large config uses that up. Once it's gone, branches
can only be listed through jsDelivr, whose copy can be months old. GitHub's git endpoints don't count
against the API, but browsers can't read them (no CORS). This Worker reads them for the page.

```
GET /v1/github/folke/lazy.nvim
→ { "head": "main", "branches": { "main": "306a055…" }, "tags": { "stable": "85c7ff3…" } }
```

- One git protocol v2 `ls-refs` request per lookup, for `HEAD`, branches and tags only. No token.
- Answers are cached for 5 minutes at Cloudflare's edge (browsers: 1 minute).
- Only github.com, only GET, names checked against GitHub's rules, 10 s timeout, 4 MB cap.
- Nothing is stored. It sees which public repositories are looked up, and the caller's IP.

The page only asks it once the API limit is used up, and only when built with `VITE_GIT_REFS_URL`.

## Develop

```sh
npm run refs:test            # unit tests; LIVE=1 also asks the real GitHub
npm run refs:dev             # the Worker on http://localhost:8787 (Node, no edge cache)
```

Then run the app against it, e.g. `VITE_GIT_REFS_URL=http://localhost:8787 npm run dev`, or the
`refs` and `dev-refs` configurations in `.claude/launch.json`.

## Deploy

```sh
cd worker
npx wrangler login
npx wrangler deploy          # → https://vimanywhere-refs.<account>.workers.dev
```

Build the app with that URL: `VITE_GIT_REFS_URL=https://vimanywhere-refs.<account>.workers.dev npm run build`.
The free plan's 100,000 requests a day is plenty: each install asks once per plugin, and only after
the API limit is used up. To limit abuse further, add a rate limiting rule for the Worker's route in
the Cloudflare dashboard.
