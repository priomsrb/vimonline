// Extracts the vendored Neovim wasm build into public/nvim/ after verifying its checksum.
// Skips work if public/nvim/ already matches the pinned zip.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = join(root, 'vendor', 'nvim-wasm');
const outDir = join(root, 'public', 'nvim');
const pin = JSON.parse(readFileSync(join(vendorDir, 'nvim-wasm.json'), 'utf8'));
const stamp = join(outDir, '.sha256');
const WANTED = ['nvim.js', 'nvim.wasm', 'nvim.data'];

if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === pin.sha256
    && WANTED.every((f) => existsSync(join(outDir, f)))) {
  process.exit(0);
}

const zip = readFileSync(join(vendorDir, pin.file));
const sha = createHash('sha256').update(zip).digest('hex');
if (sha !== pin.sha256) {
  console.error(`setup-nvim: checksum mismatch for ${pin.file}\n  expected ${pin.sha256}\n  got      ${sha}`);
  process.exit(1);
}

const files = unzipSync(zip, { filter: (f) => WANTED.includes(f.name.split('/').pop()) });
mkdirSync(outDir, { recursive: true });
for (const [name, data] of Object.entries(files)) {
  writeFileSync(join(outDir, name.split('/').pop()), data);
}
const missing = WANTED.filter((f) => !existsSync(join(outDir, f)));
if (missing.length) {
  console.error(`setup-nvim: zip is missing ${missing.join(', ')}`);
  process.exit(1);
}
writeFileSync(stamp, pin.sha256 + '\n');
console.log(`setup-nvim: extracted Neovim ${pin.nvimVersion} into public/nvim/`);
