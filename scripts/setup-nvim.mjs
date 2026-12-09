// Puts Neovim's official wasm build into public/nvim/ (git-ignored), repackaged for a small download.
//
//   node scripts/setup-nvim.mjs           download the latest nightly, but only if there's none yet
//   node scripts/setup-nvim.mjs --update  replace it with the latest nightly
//
// So a checkout keeps the build it first downloaded until it's updated on purpose. The zip is checked
// against the sha256 GitHub publishes for the release asset.
//
// The files from the zip are kept as they are in .nvim/ (git-ignored), with .nvim/.nightly.json saying
// which nightly they are. public/nvim/ is made from them (see docs/download-size.md):
//
//   nvim.js         as is
//   nvim.wasm.gz    gzipped: the worker decompresses it, so the host needn't compress anything
//   runtime.gz      gzipped: a manifest of every runtime file, then the contents of the "core" files
//                   (the ones Neovim reads at startup)
//   lazy/<path>.gz  every other runtime file, gzipped on its own. The worker fetches one the first
//                   time Neovim reads it (synchronously: Neovim blocks the worker)
//   lazy.pack       every lazy/<path>.gz in one file, for the service worker to cache them all for
//                   offline use in one download: a u32 (little-endian) header length, a JSON header
//                   { files: [[path under nvim/, length], ...] }, then the files' bytes in that order
//   fflate.js       the gunzip the worker uses for lazy files (a sync read can't use DecompressionStream)
//   startup.json    sizes of the files above that Neovim needs to start (and of the .gz ones unpacked),
//                   for the loading bar
//
// public/nvim/ is remade whenever .nvim/ changes or LAYOUT does.
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';

const RELEASE_API = 'https://api.github.com/repos/neovim/neovim/releases/tags/nightly';
const ASSET = 'nvim-wasm-emscripten.zip';
const WANTED = ['nvim.js', 'nvim.wasm', 'nvim.data'];
/** Bump when the files in public/nvim/ change shape, so every checkout remakes them. */
const LAYOUT = 6;

/**
 * Runtime files that go in runtime.gz rather than being fetched lazily: what Neovim reads while
 * starting up and opening a buffer (found by logging lazy loads, see docs/download-size.md). Missing
 * something here only costs a small synchronous fetch, so this needn't be exact.
 */
const CORE = [
  /^\/runtime\/lua\/vim\/(?!_meta\/|lsp\/_meta\/|treesitter\/_meta\/)[^]*\.lua$/,
  /^\/runtime\/lua\/nvim\//,
  /^\/runtime\/lua\/editorconfig\.lua$/,
  /^\/runtime\/plugin\//,
  /^\/runtime\/pack\/dist\/opt\/[^/]+\/plugin\//,
  /^\/runtime\/(filetype|ftplugin|ftoff|ftplugoff|indent|indoff)\.(vim|lua)$/,
  /^\/runtime\/syntax\/(syntax|synload|syncolor|nosyntax|manual|on)\.vim$/,
  /^\/runtime\/colors\/(default|vim)\.vim$/,
  /^\/runtime\/scripts\.vim$/,
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rawDir = join(root, '.nvim');
const outDir = join(root, 'public', 'nvim');
const rawInfoPath = join(rawDir, '.nightly.json');
const outInfoPath = join(outDir, '.nightly.json');
const update = process.argv.includes('--update');

const fail = (msg) => { console.error(`setup-nvim: ${msg}`); process.exit(1); };
const describe = (info) => `Neovim ${info.version} (nightly of ${info.publishedAt.slice(0, 10)})`;
const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

/** Swap a freshly written temp dir into place, so a failure never leaves a half-written one. */
function swapIn(tmp, dir) {
  rmSync(dir, { recursive: true, force: true });
  // On Windows a just-written folder is often briefly locked (virus scan, indexer): retry for a while.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, dir);
      return;
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function freshTmp(dir) {
  const tmp = dir + '.tmp';
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  return tmp;
}

// Checkouts from before .nvim/ existed have the raw files in public/nvim/: keep that build.
if (!existsSync(rawInfoPath) && WANTED.every((f) => existsSync(join(outDir, f))) && existsSync(outInfoPath)) {
  const tmp = freshTmp(rawDir);
  for (const f of [...WANTED, '.nightly.json']) copyFileSync(join(outDir, f), join(tmp, f));
  swapIn(tmp, rawDir);
  console.log('setup-nvim: moved the Neovim build from public/nvim/ to .nvim/');
}

async function get(url, what) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'vimonline-setup' } });
  } catch (e) {
    fail(`couldn't download ${what}: ${e.message}`);
  }
  if (!res.ok) fail(`couldn't download ${what}: HTTP ${res.status} for ${url}`);
  return res;
}

async function download() {
  const current = readJson(rawInfoPath);
  const release = await (await get(RELEASE_API, 'the nightly release info')).json();
  const asset = release.assets?.find((a) => a.name === ASSET);
  if (!asset) fail(`the nightly release has no ${ASSET}`);
  const info = {
    version: (release.body || '').match(/NVIM v(\S+)/)?.[1] ?? 'unknown',
    publishedAt: asset.updated_at,
    sha256: asset.digest?.replace(/^sha256:/, '') ?? null,
    url: asset.browser_download_url,
  };
  if (current?.sha256 && current.sha256 === info.sha256) {
    console.log(`setup-nvim: already on the latest nightly, ${describe(current)}`);
    return;
  }

  console.log(`setup-nvim: downloading ${describe(info)}, ${mb(asset.size)}`);
  const zip = Buffer.from(await (await get(info.url, ASSET)).arrayBuffer());
  const sha = createHash('sha256').update(zip).digest('hex');
  if (info.sha256 && sha !== info.sha256) {
    fail(`checksum mismatch for ${ASSET}\n  GitHub says ${info.sha256}\n  got         ${sha}`);
  }
  info.sha256 = sha;

  const files = unzipSync(zip, { filter: (f) => WANTED.includes(f.name.split('/').pop()) });
  const missing = WANTED.filter((f) => !Object.keys(files).some((n) => n.split('/').pop() === f));
  if (missing.length) fail(`${ASSET} is missing ${missing.join(', ')}`);

  const tmp = freshTmp(rawDir);
  for (const [name, data] of Object.entries(files)) writeFileSync(join(tmp, name.split('/').pop()), data);
  writeFileSync(join(tmp, '.nightly.json'), JSON.stringify(info, null, 2) + '\n');
  swapIn(tmp, rawDir);
  console.log(`setup-nvim: downloaded ${describe(info)}` + (current ? ` (was ${describe(current)})` : ''));
}

/** The file list Emscripten's file packager put into nvim.js: [{ filename, start, end }]. */
function packageMetadata(nvimJs) {
  const at = nvimJs.indexOf('loadPackage({"files":');
  if (at < 0) fail("couldn't find the runtime file list in nvim.js (did Emscripten's file packager change?)");
  const start = nvimJs.indexOf('{', at);
  const end = nvimJs.indexOf('})', start) + 1;
  return JSON.parse(nvimJs.slice(start, end));
}

const gz = (data) => gzipSync(data, { level: 9 });

function build() {
  const info = readJson(rawInfoPath);
  const nvimJs = readFileSync(join(rawDir, 'nvim.js'), 'utf8');
  const data = readFileSync(join(rawDir, 'nvim.data'));
  const { files } = packageMetadata(nvimJs);

  // Written in place, not swapped in: a running dev server watches public/ and keeps the folder
  // from being renamed on Windows. .nightly.json goes last, so an interrupted run is redone.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(rawDir, 'nvim.js'), join(outDir, 'nvim.js'));
  const wasmRaw = readFileSync(join(rawDir, 'nvim.wasm'));
  const wasmBytes = wasmRaw.length;
  const wasm = gz(wasmRaw);
  writeFileSync(join(outDir, 'nvim.wasm.gz'), wasm);
  copyFileSync(join(root, 'node_modules', 'fflate', 'umd', 'index.js'), join(outDir, 'fflate.js'));

  /** @type {[string, number, number][]} path, size, offset in the core blob (-1: lazy) */
  const manifest = [];
  const core = [];
  let coreBytes = 0;
  /** @type {[string, number][]} lazy.pack's index: path under nvim/, length */
  const packIndex = [];
  const packed = [];
  let lazyBytes = 0;
  let lazyCount = 0;
  for (const f of files) {
    const bytes = data.subarray(f.start, f.end);
    if (bytes.length === 0 || CORE.some((re) => re.test(f.filename))) {
      manifest.push([f.filename, bytes.length, coreBytes]);
      core.push(bytes);
      coreBytes += bytes.length;
    } else {
      manifest.push([f.filename, bytes.length, -1]);
      const path = 'lazy' + f.filename + '.gz';
      const out = join(outDir, path);
      mkdirSync(dirname(out), { recursive: true });
      const file = gz(bytes);
      writeFileSync(out, file);
      packIndex.push([path, file.length]);
      packed.push(file);
      lazyBytes += file.length;
      lazyCount++;
    }
  }
  const header = Buffer.from(JSON.stringify({ files: manifest }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const runtimeRaw = Buffer.concat([length, header, ...core]);
  const runtimeBytes = runtimeRaw.length;
  const runtime = gz(runtimeRaw);
  writeFileSync(join(outDir, 'runtime.gz'), runtime);
  const packHeader = Buffer.from(JSON.stringify({ files: packIndex }));
  const packLength = Buffer.alloc(4);
  packLength.writeUInt32LE(packHeader.length);
  writeFileSync(join(outDir, 'lazy.pack'), Buffer.concat([packLength, packHeader, ...packed]));

  // The files the worker downloads before Neovim starts, for its progress bar.
  const startup = Object.fromEntries(['nvim.js', 'nvim.wasm.gz', 'runtime.gz', 'fflate.js']
    .map((f) => [f, statSync(join(outDir, f)).size]));
  // Unpacked sizes of the .gz files: a host that sends them with Content-Encoding: gzip has the browser
  // unpack them on the way, so the worker sees these many bytes instead.
  const unpacked = { 'nvim.wasm.gz': wasmBytes, 'runtime.gz': runtimeBytes };
  writeFileSync(join(outDir, 'startup.json'), JSON.stringify({ files: startup, unpacked }) + '\n');

  writeFileSync(join(outDir, '.nightly.json'), JSON.stringify({ ...info, layout: LAYOUT }, null, 2) + '\n');
  const js = Buffer.byteLength(nvimJs);
  console.log(`setup-nvim: made public/nvim/ for ${describe(info)}\n`
    + `  startup download: ${mb(js + wasm.length + runtime.length)} `
    + `(nvim.js ${mb(js)}, nvim.wasm.gz ${mb(wasm.length)}, runtime.gz ${mb(runtime.length)}: `
    + `${files.length - lazyCount} files, ${mb(coreBytes)} unpacked)\n`
    + `  lazy runtime files: ${lazyCount}, ${mb(lazyBytes)} gzipped`);
}

if (update || !existsSync(rawInfoPath)) await download();
const raw = readJson(rawInfoPath);
const out = readJson(outInfoPath);
if (!out || out.sha256 !== raw.sha256 || out.layout !== LAYOUT || !existsSync(join(outDir, 'runtime.gz'))) build();
