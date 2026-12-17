# Contributing to Vim Online

Bugs, and configs or plugins that don't work, go in [the issues](https://github.com/priomsrb/vimonline/issues).
How the code fits together is in [AGENTS.md](AGENTS.md), and what's planned or in progress is in [TODO.md](TODO.md).

## Setup

Requires Node.js 20.19+ (or 22.12+).

```sh
npm install
npm run dev                       # http://localhost:5173
npx playwright install chromium   # once, for the tests
```

The first `npm run dev`/`build` downloads the Neovim nightly wasm build `nvim.lock.json` pins into `.nvim/`.
Moving to a newer nightly is in [docs/deploy.md](docs/deploy.md#neovim).

## Checks

```sh
npm run typecheck
npm test               # editing, files, reload, runtime files, process shims (~15 s, offline)
npm run test:lazyvim   # LazyVim/starter from GitHub and its plugins (~1 min, needs the network)
npm run test:configs   # other popular configs from GitHub (kickstart.nvim…; needs the network)
npm run test:all       # all of them
```

The tests are end-to-end: Playwright drives the real app (the dev server, real Neovim) in Chromium. It
starts `npm run dev` itself, or uses the one already running on port 5173. Keys go through
`page.keyboard`, and the tests read Neovim's state over RPC (`tests/helpers.ts`: `lua()`, `screenText()`).
When you add a workaround for a plugin, add a test for it in `tests/lazyvim/` (or a suite for another config).

A failed run leaves a report with screenshots and traces:

```sh
npx playwright show-report test-results/html
```

GitHub Actions runs `typecheck`, the build, the refs Worker's tests and `npm test` on every push to `main` and
every pull request (`.github/workflows/ci.yml`), and the LazyVim and configs suites every night and on demand
from the Actions tab (`.github/workflows/nightly.yml`). A failed run keeps `test-results/` as an artifact:
download it and open the report the same way.

### GitHub token (optional)

You don't need a token to run the tests. The LazyVim suite installs about 30 plugins, which uses up GitHub's
60 requests an hour without a token. After that the app gets branches, tags and plugin archives from the refs
Worker, and `npm run dev` serves that Worker itself at `/api/refs`. The suite passes either way, as it did with
the quota at 0.

A token keeps the tests on GitHub's API (5,000 requests an hour), the path users with a token take. It also
helps when the Worker can't reach GitHub.

1. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
   with **Public repositories (read-only)** access and no permissions. The tests only read public repositories.
2. Put it in `.env.local` in the repository root:

   ```sh
   GITHUB_TOKEN=github_pat_...
   ```

`.env.local` is git-ignored (`.env` and `.env.*` are in `.gitignore`), so the token never ends up in a commit.
`playwright.config.ts` loads the file, and a `GITHUB_TOKEN` already set in your environment takes precedence.
The tests put the token where `:VimOnlineGitHubToken` keeps it, in the test browser's own throwaway profile,
and the app only sends it to api.github.com. Vite reads `.env.local` too, but only exposes `VITE_*` variables
to the page, so `npm run dev` never serves the token.

## Commits

Use a short imperative subject line. When the reason for a change isn't obvious, explain it in the body.
