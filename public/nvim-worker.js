// @ts-check
// Web Worker hosting the Neovim wasm build (Emscripten, -pthread).
//
// This file is deliberately plain JavaScript served from public/ (not bundled):
// Emscripten starts each pthread by loading *this same URL* again as a classic worker
// named "em-pthread-N", so it must not contain ES imports.
//
// Neovim runs with --embed and speaks msgpack-RPC over stdin/stdout:
// - stdin: the main thread writes bytes into a SharedArrayBuffer ring and bumps the
//   readable counter that libuv polls (see src/nvim/shared.ts). Neovim blocks this worker
//   while it waits, so postMessage can't be used for input.
// - stdout: we hook the stdout stream and post each chunk to the main thread.
//
// Everything is wrapped in a function scope: classic worker scripts share one global scope
// with nvim.js, which declares its own top-level names (e.g. `isPthread`).
(() => {
// Keep these constants in sync with src/nvim/shared.ts.
const RING_HEADER_BYTES = 12;
const RING_HEAD = 0;
const RING_TAIL = 1;
const RING_CLOSED = 2;
const STDIN_FD = 9;

/** nvim.js / nvim.wasm / nvim.data, extracted by scripts/setup-nvim.mjs. */
const NVIM_BASE = new URL('nvim/', self.location.href).href;

const isPthread = self.name && self.name.startsWith('em-pthread');
if (isPthread) importScripts(NVIM_BASE + 'nvim.js');

/** @param {any} msg @param {Transferable[]} [transfer] */
const post = (msg, transfer = []) => self.postMessage(msg, transfer);
/** @param {string} text @param {'info'|'error'} [level] */
const log = (text, level = 'info') => post({ type: 'log', level, text });

/** @type {Int32Array} */ let ringState;
/** @type {Uint8Array} */ let ringData;
/** @type {any} */ let mod;

function unread() {
  const head = Atomics.load(ringState, RING_HEAD);
  const tail = Atomics.load(ringState, RING_TAIL);
  return (head - tail + ringData.length) % ringData.length;
}

function syncReadable() {
  mod.ccall('uv_browser_set_readable', null, ['number', 'number'], [STDIN_FD, unread()]);
}

function popByte() {
  const head = Atomics.load(ringState, RING_HEAD);
  const tail = Atomics.load(ringState, RING_TAIL);
  if (head === tail) return -1;
  const b = ringData[tail];
  Atomics.store(ringState, RING_TAIL, (tail + 1) % ringData.length);
  return b;
}

/** @param {string[]} args */
function makeArgv(args) {
  const ptrs = args.map((s) => {
    const len = mod.lengthBytesUTF8(s) + 1;
    const p = mod._malloc(len);
    mod.stringToUTF8(s, p, len);
    return p;
  });
  const argv = mod._malloc((ptrs.length + 1) * 4);
  ptrs.forEach((p, i) => mod.setValue(argv + i * 4, p, '*'));
  mod.setValue(argv + ptrs.length * 4, 0, '*');
  return { argc: ptrs.length, argv };
}

/** Make the stdin pipe look like a FIFO and fill in attrs Emscripten leaves undefined. */
function patchStat() {
  const fs = mod.FS;
  /** @param {string} p */
  const isStdinLike = (p) => p.startsWith('pipe[') || p === '/dev/stdin';
  /** @param {unknown} d */
  const validDate = (d) => d instanceof Date && !isNaN(d.getTime());
  for (const name of ['fstat', 'stat', 'lstat']) {
    if (typeof fs[name] !== 'function') continue;
    const orig = fs[name].bind(fs);
    fs[name] = (/** @type {any[]} */ ...args) => {
      const attr = orig(...args);
      const path = name === 'fstat' ? (fs.streams[args[0]]?.path ?? '') : String(args[0]);
      if (isStdinLike(path)) attr.mode = 0o010666;
      attr.dev ??= 1; attr.ino ??= 1; attr.mode ??= 0o666; attr.nlink ??= 1;
      attr.uid ??= 0; attr.gid ??= 0; attr.rdev ??= 0;
      if (typeof attr.size !== 'number' || isNaN(attr.size)) attr.size = 0;
      attr.blksize ??= 4096; attr.blocks ??= 0;
      for (const t of ['atime', 'mtime', 'ctime']) if (!validDate(attr[t])) attr[t] = new Date(0);
      return attr;
    };
  }
}

/** @param {string} path */
function mkdirp(path) {
  let cur = '';
  for (const part of path.split('/').filter(Boolean)) {
    cur += '/' + part;
    try { mod.FS.mkdir(cur); } catch { /* exists */ }
  }
}

/**
 * Put saved files in place before Neovim starts (it blocks this worker afterwards).
 * @param {{ path: string, data?: Uint8Array, mtime?: number }[]} entries
 */
function preload(entries) {
  for (const e of entries) {
    try {
      if (!e.data) { mkdirp(e.path); continue; }
      mkdirp(e.path.slice(0, e.path.lastIndexOf('/')));
      mod.FS.writeFile(e.path, e.data);
      if (e.mtime) mod.FS.utime(e.path, e.mtime, e.mtime);
    } catch (err) {
      log(`preload ${e.path} failed: ${err}`, 'error');
    }
  }
}

// --- Filesystem change reporting -------------------------------------------------------
// Neovim's files live in Emscripten's in-memory FS. We wrap the FS calls Neovim's syscalls
// go through and post every change under a watched root to the page, which persists it
// (IndexedDB for /home/user, the user's disk for /disk). Keep in sync with FsOp in shared.ts.

const WATCHED = ['/home/user/', '/disk/'];
/** Paths that change constantly and aren't worth persisting. */
const IGNORED = ['/home/user/.local/state/nvim/swap/', '/home/user/.local/state/nvim/log'];

/** @param {string} p */
function absolute(p) {
  if (!p.startsWith('/')) p = mod.FS.cwd().replace(/\/$/, '') + '/' + p;
  const out = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return '/' + out.join('/');
}

/** @param {string} p */
function watched(p) {
  const dir = p + '/';
  return WATCHED.some((w) => dir.startsWith(w) && dir !== w) && !IGNORED.some((i) => p.startsWith(i));
}

/** @param {any} change @param {Transferable[]} [transfer] */
const report = (change, transfer) => post({ type: 'fs', change }, transfer);

function watchFs() {
  const FS = mod.FS;
  const O_ACCMODE = 3;

  const close = FS.close;
  FS.close = function (/** @type {any} */ stream) {
    const result = close.apply(this, arguments);
    try {
      const path = stream.path && absolute(stream.path);
      if (path && (stream.flags & O_ACCMODE) !== 0 && FS.isFile(stream.node.mode) && watched(path)) {
        const data = FS.readFile(path);
        report({ op: 'write', path, data, mtime: Date.now() }, [data.buffer]);
      }
    } catch (err) { log(`fs watch (close) failed: ${err}`, 'error'); }
    return result;
  };

  const mkdir = FS.mkdir;
  FS.mkdir = function (/** @type {string} */ path) {
    const result = mkdir.apply(this, arguments);
    const p = absolute(path);
    if (watched(p)) report({ op: 'mkdir', path: p });
    return result;
  };

  for (const op of ['unlink', 'rmdir']) {
    const orig = FS[op];
    FS[op] = function (/** @type {string} */ path) {
      const result = orig.apply(this, arguments);
      const p = absolute(path);
      if (watched(p)) report({ op, path: p });
      return result;
    };
  }

  const rename = FS.rename;
  FS.rename = function (/** @type {string} */ from, /** @type {string} */ to) {
    const result = rename.apply(this, arguments);
    const a = absolute(from);
    const b = absolute(to);
    if (watched(a) || watched(b)) {
      let data;
      try { if (FS.isFile(FS.stat(b).mode)) data = FS.readFile(b); } catch { /* ignore */ }
      report({ op: 'rename', path: a, to: b, data }, data ? [data.buffer] : []);
    }
    return result;
  };
}

// --- Neovim's files --------------------------------------------------------------------
// scripts/setup-nvim.mjs repackages the official build (see docs/download-size.md): nvim.wasm.gz,
// runtime.gz (a manifest of every runtime file plus the contents of the ones needed at startup) and
// lazy/<path>.gz for the rest, fetched the first time Neovim reads them. Everything is gzipped here
// so it's small whatever the host does; if the host also sent Content-Encoding the browser has
// already unpacked it, so the gzip magic bytes decide.

/** @param {Uint8Array} b */
const isGzip = (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

// Startup download progress, for the page's loading bar, against the file sizes setup-nvim.mjs wrote
// to startup.json (Content-Length can't be used: it's the compressed size when the host compresses).
// Bytes are counted as they arrive. A host that sends our .gz files with Content-Encoding: gzip has the
// browser unpack them first (vite preview does), so the worker sees more bytes than go over the
// network: those files count as the share of their unpacked size received, or the bar would be full
// while nvim.wasm is still a third downloaded.
/** @type {{ total: number, lastPost: number, sizes: Record<string, number>, unpacked: Record<string, number>, files: Record<string, { bytes: number, unpacked: boolean }>, complete: boolean }} */
const download = { total: 0, lastPost: 0, sizes: {}, unpacked: {}, files: {}, complete: false };

function downloaded() {
  if (download.complete) return download.total;
  let loaded = 0;
  for (const [name, f] of Object.entries(download.files)) {
    const size = download.sizes[name] ?? 0;
    const full = f.unpacked ? download.unpacked[name] : size;
    loaded += full ? Math.min(size, Math.round((f.bytes / full) * size)) : 0;
  }
  return Math.min(loaded, download.total);
}

/** @param {boolean} [force] */
function postDownload(force) {
  const now = Date.now();
  if (!force && now - download.lastPost < 100) return;
  download.lastPost = now;
  post({ type: 'download', loaded: downloaded(), total: download.total });
}

/** Fetch one of the startup files, counting its bytes as downloaded. @param {string} name */
async function fetchCounted(name) {
  const res = await fetch(NVIM_BASE + name);
  if (!res.ok || !res.body) throw new Error(`${res.status} fetching ${NVIM_BASE + name}`);
  const file = { bytes: 0, unpacked: false };
  download.files[name] = file;
  return res.body.pipeThrough(new TransformStream({
    transform(chunk, ctrl) {
      // Our .gz files start with gzip's magic bytes, unless the browser has already unpacked them.
      if (file.bytes === 0 && name.endsWith('.gz') && !isGzip(chunk)) file.unpacked = true;
      file.bytes += chunk.length;
      if (download.total) postDownload();
      ctrl.enqueue(chunk);
    },
  }));
}

/** Fetch a gzipped startup file as a decompressed stream. */
async function fetchGunzipped(/** @type {string} */ name) {
  const [peek, body] = (await fetchCounted(name)).tee();
  const reader = peek.getReader();
  const { value } = await reader.read();
  reader.cancel().catch(() => {});
  return value && isGzip(value) ? body.pipeThrough(new DecompressionStream('gzip')) : body;
}

/** A script as a blob: URL, so it's downloaded once, with progress, and run with importScripts. */
async function fetchScript(/** @type {string} */ name) {
  const blob = await new Response(await fetchCounted(name)).blob();
  return URL.createObjectURL(new Blob([blob], { type: 'text/javascript' }));
}

/** Compiles while it downloads; imports aren't needed until instantiateWasm. */
async function compileWasm() {
  const body = await fetchGunzipped('nvim.wasm.gz');
  return WebAssembly.compileStreaming(new Response(body, { headers: { 'Content-Type': 'application/wasm' } }));
}

/** @type {Promise<WebAssembly.Module>} */ let wasmModule;

/** @param {any} imports @param {(inst: WebAssembly.Instance, mod: WebAssembly.Module) => void} done */
function instantiateWasm(imports, done) {
  (async () => {
    const module = await wasmModule;
    done(await WebAssembly.instantiate(module, imports), module);
  })().catch((e) => log(`loading nvim.wasm failed: ${e?.message ?? e}`, 'error'));
  return {};
}

/** @returns {Promise<{ files: [string, number, number][], blob: Uint8Array }>} */
async function fetchRuntime() {
  const buf = new Uint8Array(await new Response(await fetchGunzipped('runtime.gz')).arrayBuffer());
  const len = new DataView(buf.buffer).getUint32(0, true);
  const { files } = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + len)));
  return { files, blob: buf.subarray(4 + len) };
}

/** Read one lazy runtime file. Synchronous: Neovim is blocking this worker. @param {string} path */
function fetchLazy(path) {
  const url = NVIM_BASE + 'lazy' + path.split('/').map(encodeURIComponent).join('/') + '.gz';
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  xhr.responseType = 'arraybuffer';
  xhr.send();
  if (xhr.status !== 200) throw new Error(`HTTP ${xhr.status}`);
  // Hosts with a single-page-app fallback (and Vite's dev server) answer a missing file with index.html.
  if (/text\/html/.test(xhr.getResponseHeader('Content-Type') || '')) throw new Error('not found');
  const bytes = new Uint8Array(xhr.response);
  // @ts-ignore -- global defined by fflate.js
  return isGzip(bytes) ? fflate.gunzipSync(bytes) : bytes;
}

/**
 * Put the runtime files in Neovim's FS: core files with their contents, lazy ones as files of the
 * right size whose contents (MEMFS keeps them in node.contents) are fetched on first use.
 * @param {{ files: [string, number, number][], blob: Uint8Array }} runtime
 */
function installRuntime(runtime) {
  const FS = mod.FS;
  /** @param {any} node @param {Uint8Array} value */
  const setContents = (node, value) => Object.defineProperty(node, 'contents', {
    value, writable: true, configurable: true, enumerable: true,
  });
  let lazyLoaded = 0;
  for (const [path, size, offset] of runtime.files) {
    const slash = path.lastIndexOf('/');
    mkdirp(path.slice(0, slash));
    let node;
    try { node = FS.lookupPath(path).node; } catch { /* not there yet */ }
    node ??= FS.createDataFile(path.slice(0, slash), path.slice(slash + 1), new Uint8Array(0), true, true, true);
    if (offset >= 0) {
      setContents(node, runtime.blob.subarray(offset, offset + size));
      node.usedBytes = size;
      continue;
    }
    node.usedBytes = size;
    Object.defineProperty(node, 'contents', {
      configurable: true,
      enumerable: true,
      get() {
        let data;
        // The page shows a note if this takes a while (Neovim is frozen until it's done).
        post({ type: 'lazy-fetch', path, loading: true });
        try {
          data = fetchLazy(path);
        } catch (e) {
          log(`couldn't load ${path}: ${/** @type {any} */ (e)?.message ?? e}`, 'error');
          throw new FS.ErrnoError(29); // EIO
        } finally {
          post({ type: 'lazy-fetch', path, loading: false });
        }
        lazyLoaded++;
        if (self.VIMONLINE_LOG_LAZY) log(`lazy load #${lazyLoaded}: ${path}`);
        setContents(node, data);
        node.usedBytes = data.length;
        return data;
      },
      set(/** @type {Uint8Array} */ v) { setContents(node, v); },
    });
  }
}

/**
 * Hook Neovim's stdin to the ring and its stdout to the page, and make the FS look like what Neovim
 * expects (also needed by the ?bare page: Neovim can't run in the browser without it).
 */
function connectStdio() {
  const statePtr = mod.ccall('uv_browser_get_shared_state_ptr', 'number', [], []);
  post({ type: 'shared-state', memory: mod.HEAPU8.buffer, statePtr });

  const stdin = mod.FS.streams[0];
  if (!stdin.tty) throw new Error('stdin is not TTY-backed');
  stdin.tty.ops.get_char = () => {
    const b = popByte();
    if (b !== -1) {
      syncReadable();
      return b;
    }
    if (Atomics.load(ringState, RING_CLOSED) === 1) return null; // EOF
    return undefined; // EAGAIN
  };
  // Emscripten's TTY read calls get_char once per byte, and each byte cost a ccall (syncReadable):
  // ~7 MB/s, so dropping a folder of photos took seconds. Copy whole runs from the ring instead.
  // stdin shares its tty (and these stream_ops) with stdout, which never reads.
  stdin.stream_ops.read = (
    /** @type {any} */ _s, /** @type {Int8Array} */ buf, /** @type {number} */ off, /** @type {number} */ len,
  ) => {
    const head = Atomics.load(ringState, RING_HEAD);
    let tail = Atomics.load(ringState, RING_TAIL);
    const n = Math.min(len, (head - tail + ringData.length) % ringData.length);
    if (n === 0) {
      if (Atomics.load(ringState, RING_CLOSED) === 1) return 0; // EOF
      throw new mod.FS.ErrnoError(6); // EAGAIN
    }
    const dst = new Uint8Array(buf.buffer, buf.byteOffset + off, n);
    const first = Math.min(n, ringData.length - tail);
    dst.set(ringData.subarray(tail, tail + first));
    if (first < n) dst.set(ringData.subarray(0, n - first), first);
    tail = (tail + n) % ringData.length;
    Atomics.store(ringState, RING_TAIL, tail);
    syncReadable();
    return n;
  };

  const stdout = mod.FS.streams[1];
  stdout.stream_ops.write = (
    /** @type {any} */ _s, /** @type {Uint8Array} */ buf, /** @type {number} */ off, /** @type {number} */ len,
  ) => {
    const chunk = buf.slice(off, off + len);
    post({ type: 'stdout', bytes: chunk }, [chunk.buffer]);
    return len;
  };
}

/** @param {any} m */
function setEnv(m) {
  m.ENV.TERM = 'xterm-256color';
  m.ENV.HOME = '/home/user';
  m.ENV.VIMRUNTIME = '/runtime';
}

function makeDirs() {
  patchStat();
  for (const dir of ['/home/user/.config/nvim', '/home/user/.local/share/nvim', '/runtime/parser']) {
    mkdirp(dir);
  }
  // Treesitter parsers are linked statically in this build; these placeholders let
  // Neovim's parser lookup on 'runtimepath' succeed (same as the upstream demo).
  for (const p of ['lua', 'c', 'vim', 'vimdoc', 'query', 'markdown', 'markdown_inline']) {
    try { mod.FS.writeFile(`/runtime/parser/${p}.so`, ''); } catch { /* ignore */ }
  }
}

/** @param {string[]} args */
async function runNvim(args) {
  const { argc, argv } = makeArgv(args);
  post({ type: 'started' });
  let code = 0;
  try {
    code = await mod._nvim_main(argc, argv);
  } catch (/** @type {any} */ e) {
    if (e?.name === 'ExitStatus') code = e.status ?? 0;
    else { log(`Neovim crashed: ${e?.message}\n${e?.stack}`, 'error'); code = -1; }
  }
  post({ type: 'exit', code });
}

/**
 * ?bare (dev only): the official build as downloaded. Emscripten loads nvim.wasm and the whole
 * nvim.data itself; nothing is preloaded, nothing is watched, and the page runs none of our Lua.
 * @param {string} base
 * @param {string[]} args
 */
async function startBare(base, args) {
  importScripts(base + 'nvim.js');
  // @ts-ignore -- global defined by nvim.js
  mod = await createNvim({
    locateFile: (/** @type {string} */ p) => base + p,
    noInitialRun: true,
    stdout: () => {},
    stderr: () => {},
    print: (/** @type {string} */ t) => log(t),
    printErr: (/** @type {string} */ t) => post({ type: 'stderr', text: t }),
    preRun: [setEnv],
  });
  connectStdio();
  makeDirs();
  await runNvim(args);
}

/** @param {{ ring: SharedArrayBuffer, args: string[], preload?: any[], logLazy?: boolean, stockBase?: string }} msg */
async function start(msg) {
  ringState = new Int32Array(msg.ring, 0, 3);
  ringData = new Uint8Array(msg.ring, RING_HEADER_BYTES);
  if (msg.stockBase) return startBare(msg.stockBase, msg.args);
  // @ts-ignore
  self.VIMONLINE_LOG_LAZY = msg.logLazy;
  // Everything Neovim needs to start is fetched in parallel. Without startup.json (an older
  // public/nvim/) there's no total, so no progress is reported.
  const sizes = fetch(NVIM_BASE + 'startup.json').then((r) => (r.ok ? r.json() : null)).then((j) => {
    if (!j?.files) return;
    download.sizes = j.files;
    download.unpacked = j.unpacked ?? {};
    download.total = Object.values(j.files).reduce((a, b) => a + b, 0);
    postDownload(true);
  }).catch(() => {});
  wasmModule = compileWasm();
  const runtime = fetchRuntime();
  const scripts = Promise.all([fetchScript('nvim.js'), fetchScript('fflate.js')]);
  for (const p of [wasmModule, runtime, scripts]) p.catch(() => {}); // awaited below
  Promise.all([sizes, wasmModule, runtime, scripts]).then(() => {
    download.complete = true;
    if (download.total) postDownload(true);
  }, () => {});
  importScripts(...(await scripts));

  // @ts-ignore -- global defined by nvim.js
  mod = await createNvim({
    locateFile: (/** @type {string} */ p) => NVIM_BASE + p,
    instantiateWasm,
    // The build's own file package (nvim.data) isn't shipped: hand it an empty one, so it only makes
    // empty files, and installRuntime() fills them in.
    getPreloadedPackage: () => new ArrayBuffer(0),
    noInitialRun: true,
    stdout: () => {},
    stderr: () => {},
    print: (/** @type {string} */ t) => log(t),
    printErr: (/** @type {string} */ t) => post({ type: 'stderr', text: t }),
    preRun: [setEnv],
  });

  connectStdio();
  installRuntime(await runtime);
  makeDirs();
  preload(msg.preload || []);
  watchFs();
  await runNvim(msg.args);
}

if (!isPthread) {
  self.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === 'init') {
      start(msg).catch((e) => log(`worker start failed: ${e?.message ?? e}\n${e?.stack ?? ''}`, 'error'));
    } else if (msg.type === 'shutdown' && ringState) {
      Atomics.store(ringState, RING_CLOSED, 1);
      syncReadable();
    }
  };
}
})();
