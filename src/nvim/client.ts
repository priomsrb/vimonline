// Main-thread side of the Neovim worker: stdin ring buffer + msgpack-RPC client.

import { Decoder, encode } from './msgpack';
import {
  RING_HEAD, RING_HEADER_BYTES, RING_TAIL, RING_CAPACITY, STDIN_FD, MAX_MESSAGE_BYTES,
  UV_GENERATION, UV_READABLE, UV_STATE_INTS,
  type FsOp, type PreloadEntry, type WorkerInMessage, type WorkerOutMessage,
} from './shared';

type NotificationHandler = (args: unknown[]) => void;
type RequestHandler = (args: unknown[]) => unknown | Promise<unknown>;

export class NvimError extends Error {
  constructor(readonly method: string, readonly detail: unknown) {
    super(`${method}: ${Array.isArray(detail) ? detail[1] : JSON.stringify(detail)}`);
  }
}

export class NvimClient {
  private readonly worker: Worker;
  private readonly ringState: Int32Array;
  private readonly ringData: Uint8Array;
  private uvState: Int32Array | null = null;
  private pendingBytes: Uint8Array[] = [];
  private readonly decoder = new Decoder();
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private readonly notifyHandlers = new Map<string, NotificationHandler[]>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private startedResolve!: () => void;
  /** Resolves once Neovim's main() is running and reading stdin. */
  readonly started = new Promise<void>((r) => (this.startedResolve = r));
  onExit: (code: number) => void = () => {};
  onStderr: (text: string) => void = (t) => console.warn('[nvim]', t);
  /** Progress of the startup download (Neovim's wasm and runtime); loaded === total when done. */
  onDownload: (loaded: number, total: number) => void = () => {};
  /** A runtime file started or finished downloading on first read; Neovim waits meanwhile. */
  onLazyFetch: (path: string, loading: boolean) => void = () => {};
  /** A file changed inside Neovim under a watched root (see FsOp). */
  onFsChange: (change: FsOp) => void = () => {};

  /** `stockBase`: see WorkerInMessage (the ?bare page). */
  constructor(args: string[] = ['nvim', '--embed'], preload: PreloadEntry[] = [], stockBase?: string) {
    const ring = new SharedArrayBuffer(RING_HEADER_BYTES + RING_CAPACITY);
    this.ringState = new Int32Array(ring, 0, 3);
    this.ringData = new Uint8Array(ring, RING_HEADER_BYTES);
    // Plain classic worker from public/ (see the comment at the top of public/nvim-worker.js).
    this.worker = new Worker(import.meta.env.BASE_URL + 'nvim-worker.js');
    this.worker.onmessage = (ev: MessageEvent<WorkerOutMessage>) => this.onWorkerMessage(ev.data);
    this.worker.onerror = (e) => console.error('[nvim worker]', e.message);
    // Each buffer once: entries can be views of one buffer (files unpacked from a .tar.gz), and listing a
    // buffer twice makes postMessage throw.
    const transfer = [...new Set(preload.flatMap((e) => (e.data ? [e.data.buffer as ArrayBuffer] : [])))];
    const logLazy = new URLSearchParams(location.search).has('loglazy');
    this.worker.postMessage({ type: 'init', ring, args, preload, logLazy, stockBase } satisfies WorkerInMessage, transfer);
  }

  request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    const bytes = encode([0, id, method, params]);
    if (bytes.length > MAX_MESSAGE_BYTES) {
      return Promise.reject(new Error(`${method}: message too large (${bytes.length} bytes); split it up`));
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      this.write(bytes);
    });
  }

  /** Run Lua in Neovim: `...` receives `args`. */
  lua<T = unknown>(code: string, args: unknown[] = []): Promise<T> {
    return this.request<T>('nvim_exec_lua', [code, args]);
  }

  notify(method: string, params: unknown[] = []): void {
    this.write(encode([2, method, params]));
  }

  /** Subscribe to notifications from Neovim (e.g. "redraw", or ones sent with rpcnotify()). */
  on(method: string, handler: NotificationHandler): void {
    const list = this.notifyHandlers.get(method) ?? [];
    list.push(handler);
    this.notifyHandlers.set(method, list);
  }

  /** Handle requests from Neovim (sent with rpcrequest()). */
  handle(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  terminate(): void {
    this.worker.terminate();
  }

  private onWorkerMessage(msg: WorkerOutMessage): void {
    switch (msg.type) {
      case 'stdout':
        this.decoder.feed(msg.bytes);
        for (let m = this.decoder.next(); m !== undefined; m = this.decoder.next()) this.dispatch(m as unknown[]);
        break;
      case 'shared-state':
        this.uvState = new Int32Array(msg.memory, msg.statePtr, UV_STATE_INTS);
        this.flushPending();
        break;
      case 'started':
        this.startedResolve();
        break;
      case 'download':
        this.onDownload(msg.loaded, msg.total);
        break;
      case 'lazy-fetch':
        this.onLazyFetch(msg.path, msg.loading);
        break;
      case 'fs':
        this.onFsChange(msg.change);
        break;
      case 'stderr':
        this.onStderr(msg.text);
        break;
      case 'log':
        (msg.level === 'error' ? console.error : console.info)('[nvim worker]', msg.text);
        break;
      case 'exit':
        this.onExit(msg.code);
        break;
    }
  }

  private dispatch(msg: unknown[]): void {
    const kind = msg[0];
    if (kind === 1) {
      const [, id, err, result] = msg as [number, number, unknown, unknown];
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (err) p.reject(new NvimError(p.method, err));
      else p.resolve(result);
    } else if (kind === 2) {
      const [, method, params] = msg as [number, string, unknown[]];
      for (const h of this.notifyHandlers.get(method) ?? []) {
        try { h(params); } catch (e) { console.error(`notification ${method} handler failed`, e); }
      }
    } else if (kind === 0) {
      const [, id, method, params] = msg as [number, number, string, unknown[]];
      const h = this.requestHandlers.get(method);
      Promise.resolve()
        .then(() => {
          if (!h) throw new Error(`no handler for request ${method}`);
          return h(params);
        })
        .then(
          (result) => this.write(encode([1, id, null, result ?? null])),
          (e) => this.write(encode([1, id, String(e?.message ?? e), null])),
        );
    }
  }

  private write(bytes: Uint8Array): void {
    this.pendingBytes.push(bytes);
    this.flushPending();
  }

  /** Copy queued bytes into the ring buffer and wake Neovim's libuv poll loop. */
  private flushPending(): void {
    const cap = this.ringData.length;
    while (this.pendingBytes.length) {
      const bytes = this.pendingBytes[0];
      const head = Atomics.load(this.ringState, RING_HEAD);
      const tail = Atomics.load(this.ringState, RING_TAIL);
      const free = (tail - head - 1 + cap) % cap;
      if (free < bytes.length) {
        // Ring full: retry shortly (Neovim is busy). Messages must stay whole and in order.
        setTimeout(() => this.flushPending(), 5);
        break;
      }
      const first = Math.min(bytes.length, cap - head);
      this.ringData.set(bytes.subarray(0, first), head);
      if (first < bytes.length) this.ringData.set(bytes.subarray(first), 0);
      Atomics.store(this.ringState, RING_HEAD, (head + bytes.length) % cap);
      this.pendingBytes.shift();
    }
    if (this.uvState) {
      const head = Atomics.load(this.ringState, RING_HEAD);
      const tail = Atomics.load(this.ringState, RING_TAIL);
      Atomics.store(this.uvState, UV_READABLE + STDIN_FD, (head - tail + cap) % cap);
      Atomics.add(this.uvState, UV_GENERATION, 1);
      Atomics.notify(this.uvState, UV_GENERATION);
    }
  }
}
