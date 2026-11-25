# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

VimAnywhere: real Neovim compiled to WebAssembly, running in the browser, with a custom
JS/TS frontend. We do **not** reimplement Vim — all editing logic is Neovim's.

The plan and current status live in [TODO.md](TODO.md). Read it first, and keep it updated:
tick items off as they land, and add new items you discover.

## Architecture (target)

- **Neovim wasm** runs in a Web Worker (upstream `wasm32-emscripten` build).
- **Main thread** talks to it over msgpack-RPC; renders `ext_linegrid` UI events; sends keys
  via `nvim_input`.
- **Storage layer** is an abstraction (OPFS / IndexedDB now, cloud later). Nothing else should
  talk to storage APIs directly.
- **Plugin fetcher** downloads repos directly from the user's browser (GitHub API + raw files,
  jsDelivr fallback, optional user-supplied CORS proxy). No proxy or backend run by us.

## Constraints

- **Static site only** for now. No server-side code.
- **Cross-origin isolation is required** (SharedArrayBuffer): the dev server must send
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- **Chromium is the primary target**, but Firefox and Safari must still load and edit;
  feature-detect (File System Access API, Keyboard Lock, etc.) and degrade gracefully.
  Never gate the whole app on a Chromium-only API.
- **No external binaries** exist in the wasm sandbox (no git, shell, curl). Anything that
  needs them must be shimmed in JS or reported clearly to the user.
- **Privacy:** user files, configs and tokens stay in the browser. Don't send them anywhere
  except the plugin hosts the user's config names.

## Conventions

- TypeScript, Vite. Keep the Neovim build reproducible (pinned commit, scripted build).
- Prefer small modules with clear boundaries: `worker/`, `rpc/`, `ui/`, `input/`, `storage/`,
  `plugins/`.
- Record spike results and non-obvious findings in `docs/`.
- Commit messages: short imperative subject; explain *why* in the body when not obvious.
