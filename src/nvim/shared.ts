// Layout shared between the main thread and the Neovim worker.
// Keep in sync with the constants at the top of public/nvim-worker.js.

/** Stdin ring buffer: SharedArrayBuffer with an Int32 header followed by the data bytes. */
export const RING_CAPACITY = 4 << 20;
/** Largest single RPC message we send; bigger payloads must be split (see files/inject.ts). */
export const MAX_MESSAGE_BYTES = 1 << 20;
export const RING_HEADER_BYTES = 12;
export const RING_HEAD = 0; // next write index (main thread)
export const RING_TAIL = 1; // next read index (worker)
export const RING_CLOSED = 2; // 1 = stdin closed

/**
 * libuv watcher index of Neovim's stdin in the Emscripten build. The C side
 * (src/wasm/wasm_stubs.c, uv_browser_shared_state_t) polls readable[fd] for it.
 */
export const STDIN_FD = 9;

/** Int32 offsets within uv_browser_shared_state_t: [generation, readable[256], writable[256]]. */
export const UV_GENERATION = 0;
export const UV_READABLE = 1;
export const UV_STATE_INTS = 1 + 256 + 256;

/** A file or directory to place in Neovim's filesystem before it starts. */
export interface PreloadEntry {
  path: string;
  /** Absent for directories. */
  data?: Uint8Array;
  mtime?: number;
}

/**
 * A filesystem change made inside Neovim, under a watched root (/home/user, /disk).
 * Reported by the worker as it happens; the page persists it.
 */
export type FsOp =
  | { op: 'write'; path: string; data: Uint8Array; mtime: number }
  | { op: 'mkdir'; path: string }
  | { op: 'unlink'; path: string }
  | { op: 'rmdir'; path: string }
  /** For files, `data` is the content (so a move between storage backends can be done). */
  | { op: 'rename'; path: string; to: string; data?: Uint8Array };

export type WorkerInMessage =
  | {
      type: 'init'; ring: SharedArrayBuffer; args: string[]; preload: PreloadEntry[];
      /** Log every runtime file fetched lazily (page URL has ?loglazy), to tune CORE in setup-nvim.mjs. */
      logLazy: boolean;
      /**
       * ?bare (dev only): run the official build as downloaded, from this URL (nvim.js, nvim.wasm,
       * nvim.data), without our runtime repackaging or filesystem hooks.
       */
      stockBase?: string;
    }
  | { type: 'shutdown' };

export type WorkerOutMessage =
  | { type: 'shared-state'; memory: SharedArrayBuffer; statePtr: number }
  | { type: 'fs'; change: FsOp }
  | { type: 'started' }
  /** Bytes of Neovim's startup files downloaded so far (loaded === total when done). */
  | { type: 'download'; loaded: number; total: number }
  /** A runtime file is being fetched on first read (Neovim waits for it). */
  | { type: 'lazy-fetch'; path: string; loading: boolean }
  | { type: 'stdout'; bytes: Uint8Array }
  | { type: 'stderr'; text: string }
  | { type: 'log'; level: 'info' | 'error'; text: string }
  | { type: 'exit'; code: number };
