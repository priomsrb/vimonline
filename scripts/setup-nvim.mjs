// Puts Neovim's official wasm build into public/nvim/ (git-ignored).
//
//   node scripts/setup-nvim.mjs           download the latest nightly, but only if public/nvim/ is empty
//   node scripts/setup-nvim.mjs --update  replace it with the latest nightly
//
// So a checkout keeps the build it first downloaded until it's updated on purpose. The zip is checked
// against the sha256 GitHub publishes for the release asset, and public/nvim/.nightly.json records
// which nightly it is.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const RELEASE_API = 'https://api.github.com/repos/neovim/neovim/releases/tags/nightly';
const ASSET = 'nvim-wasm-emscripten.zip';
const WANTED = ['nvim.js', 'nvim.wasm', 'nvim.data'];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'nvim');
const infoPath = join(outDir, '.nightly.json');
const update = process.argv.includes('--update');

const fail = (msg) => { console.error(`setup-nvim: ${msg}`); process.exit(1); };
const describe = (info) => `Neovim ${info.version} (nightly of ${info.publishedAt.slice(0, 10)})`;

const installed = WANTED.every((f) => existsSync(join(outDir, f)));
const current = existsSync(infoPath) ? JSON.parse(readFileSync(infoPath, 'utf8')) : null;
if (installed && !update) process.exit(0);

async function get(url, what) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'vimanywhere-setup' } });
  } catch (e) {
    fail(`couldn't download ${what}: ${e.message}`);
  }
  if (!res.ok) fail(`couldn't download ${what}: HTTP ${res.status} for ${url}`);
  return res;
}

const release = await (await get(RELEASE_API, 'the nightly release info')).json();
const asset = release.assets?.find((a) => a.name === ASSET);
if (!asset) fail(`the nightly release has no ${ASSET}`);
const info = {
  version: (release.body || '').match(/NVIM v(\S+)/)?.[1] ?? 'unknown',
  publishedAt: asset.updated_at,
  sha256: asset.digest?.replace(/^sha256:/, '') ?? null,
  url: asset.browser_download_url,
};

if (installed && current?.sha256 && current.sha256 === info.sha256) {
  console.log(`setup-nvim: already on the latest nightly, ${describe(current)}`);
  process.exit(0);
}

console.log(`setup-nvim: downloading ${describe(info)}, ${(asset.size / 1e6).toFixed(1)} MB`);
const zip = Buffer.from(await (await get(info.url, ASSET)).arrayBuffer());
const sha = createHash('sha256').update(zip).digest('hex');
if (info.sha256 && sha !== info.sha256) {
  fail(`checksum mismatch for ${ASSET}\n  GitHub says ${info.sha256}\n  got         ${sha}`);
}
info.sha256 = sha;

const files = unzipSync(zip, { filter: (f) => WANTED.includes(f.name.split('/').pop()) });
const missing = WANTED.filter((f) => !Object.keys(files).some((n) => n.split('/').pop() === f));
if (missing.length) fail(`${ASSET} is missing ${missing.join(', ')}`);

// Extract next to public/nvim/ and swap it in, so a failure never leaves a half-written build.
const tmpDir = outDir + '.tmp';
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });
for (const [name, data] of Object.entries(files)) writeFileSync(join(tmpDir, name.split('/').pop()), data);
writeFileSync(join(tmpDir, '.nightly.json'), JSON.stringify(info, null, 2) + '\n');
rmSync(outDir, { recursive: true, force: true });
renameSync(tmpDir, outDir);

console.log(`setup-nvim: installed ${describe(info)} into public/nvim/`
  + (current ? ` (was ${describe(current)})` : ''));
