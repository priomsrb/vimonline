// Layout shared between the main thread and the Neovim worker.
// Keep in sync with the constants at the top of public/nvim-worker.js.

/** Stdin ring buffer: SharedArrayBuffer with an Int32 header followed by the data bytes. */
export const RING_CAPACITY = 1 << 20;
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

export type WorkerInMessage =
  | { type: 'init'; ring: SharedArrayBuffer; args: string[] }
  | { type: 'shutdown' };

export type WorkerOutMessage =
  | { type: 'shared-state'; memory: SharedArrayBuffer; statePtr: number }
  | { type: 'started' }
  | { type: 'stdout'; bytes: Uint8Array }
  | { type: 'stderr'; text: string }
  | { type: 'log'; level: 'info' | 'error'; text: string }
  | { type: 'exit'; code: number };
