# Deploying

The site is static files on Cloudflare (`wrangler.toml` at the root, Workers static assets), at
[usevim.online](https://usevim.online), plus one Worker script (`worker/src/site.ts`) that runs only for
`/api/*`: the refs lookup at `/api/refs` ([worker/README.md](../worker/README.md)), same origin only and 500
requests a minute per IP. Deploys are by hand, one command, from your machine, and ship both together.

## Every deploy

```sh
npm run deploy             # check, test, build, make it live, tag the commit deploy-<date>-<time>
```

or, to look at it first:

```sh
npm run deploy:preview     # check, test, build, upload: prints a preview URL, nothing goes live
npm run deploy:promote     # make that same upload live (no rebuild), tag the commit
```

`scripts/deploy.mjs` refuses to run unless you're on `main` with nothing uncommitted and `main` matches GitHub, so
whatever is live is a pushed commit. It runs `npm run typecheck` and `npm test` (`--skip-tests` skips them, for an
urgent fix you've already tested), then builds with `VITE_GIT_REFS_URL=/api/refs` (`REFS_URL` in the script; the
`VIMONLINE_REFS_URL` environment variable overrides it, `''` for none). `npm run preview` serves `/api/refs`
too, so such a build works locally.

- **Undo:** `npx wrangler rollback` puts the previous version back within seconds. Open pages show the
  "new version, Reload" hint as for any deploy.
- **History:** `git tag -l 'deploy-*'`, or `npx wrangler deployments list`.
- **Preview URLs** are their own origin, so they start with an empty profile (no files or config from
  usevim.online), and use their own version's `/api/refs`. Fine for testing; don't send users there.
- The service worker serves `index.html` cache-first: after a deploy, an open page picks it up one reload late.

## Neovim

`nvim.lock.json` pins the Neovim build every checkout and deploy uses: a copy of the official nightly zip kept as
a release of this repository (`nvim-<version>`), with when Neovim published it (`publishedAt`), when we downloaded
it (`retrievedAt`), and checksums of our copy and Neovim's original. `npm run setup` (run by `dev`/`build`)
installs exactly that build and refuses one whose checksum doesn't match.

To move to a newer nightly (needs `gh` signed in with push access to this repository):

```sh
npm run nvim:update        # downloads the latest nightly, keeps it as a release, rewrites nvim.lock.json
npm test && npm run test:lazyvim
git commit -m "Update Neovim to <version>" nvim.lock.json
```

To go back, restore `nvim.lock.json` from git and run `npm run setup`. If you don't keep an update, delete its
release on GitHub (it's harmless if left).

The first release (`nvim-0.13.0-dev-2236-g5c93b989db`) is repacked: Neovim replaced that nightly before we kept
the zip, so it holds the same `nvim.js`, `nvim.wasm` and `nvim.data`, byte for byte, in a new zip.

## First-time setup

1. **Cloudflare account** and `npx wrangler@4.173.1 login` (opens a browser).
2. **Domain:** buy usevim.online, through Cloudflare Registrar if it offers `.online`, or anywhere else with its
   nameservers pointed at Cloudflare. Wait for Cloudflare to show the zone as active.
3. **Site:** `npm run deploy` (to `usevim.online`, and `vimonline.<account>.workers.dev`).
4. **Check on the real host:** headers on the first response (no reload on the first visit), `/<owner>/<repo>`
   links, install as an app, offline after one visit, a second deploy showing the Reload hint.

Once the domain works, consider `workers_dev = false` in `wrangler.toml` so users only ever see one origin (each
origin has its own saved files). Preview URLs need the workers.dev subdomain, so check they still work first.

## Costs

Free on Cloudflare's free plan: static files aren't billed, and Workers bill requests, not bandwidth (100,000 a
day free; over that they fail rather than bill). Files must stay under 25 MiB each (the largest, `nvim.wasm.gz`,
is about 2 MB) and 20,000 per deploy (about 2,100 now).
