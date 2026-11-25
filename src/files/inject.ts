// Copy files into a running Neovim's filesystem over RPC (the worker can't take messages
// once Neovim is running). Large payloads are split so each RPC message stays small.

import type { NvimClient } from '../nvim/client';
import type { PreloadEntry } from '../nvim/shared';

const CHUNK_BYTES = 512 * 1024;

const WRITE_LUA = `
for _, f in ipairs(...) do
  if f.dir then
    vim.fn.mkdir(f.path, 'p')
  else
    vim.fn.mkdir(vim.fn.fnamemodify(f.path, ':h'), 'p')
    local fh = assert(io.open(f.path, f.append and 'ab' or 'wb'))
    fh:write(f.data)
    fh:close()
  end
end
`;

interface Piece {
  path: string;
  dir?: boolean;
  data?: Uint8Array;
  append?: boolean;
}

export async function writeIntoNvim(nvim: NvimClient, entries: PreloadEntry[]): Promise<void> {
  let batch: Piece[] = [];
  let size = 0;
  const send = async () => {
    if (batch.length) await nvim.lua(WRITE_LUA, [batch]);
    batch = [];
    size = 0;
  };
  for (const e of entries) {
    if (!e.data) {
      batch.push({ path: e.path, dir: true });
      continue;
    }
    if (e.data.length === 0) {
      batch.push({ path: e.path, data: e.data });
      continue;
    }
    for (let off = 0; off < e.data.length; off += CHUNK_BYTES) {
      const part = e.data.subarray(off, off + CHUNK_BYTES);
      if (size + part.length > CHUNK_BYTES) await send();
      batch.push({ path: e.path, data: part, append: off > 0 });
      size += part.length;
    }
  }
  await send();
}
