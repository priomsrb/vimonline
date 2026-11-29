// Recognising a dropped Vim/Neovim config and installing it as the user's config.
//
// Neovim reads ~/.config/nvim/init.lua or init.vim. A Vim config (.vimrc, or a .vim folder) is
// installed where Vim keeps it and loaded through a small init.vim, as `:h nvim-from-vim` suggests.

import type { NvimClient } from '../nvim/client';
import type { PreloadEntry } from '../nvim/shared';
import { writeIntoNvim } from '../files/inject';

/**
 * 'vim-home' is a .vimrc and a .vim folder together (from a GitHub dotfiles repo): its files' paths
 * are relative to ~, i.e. `.vimrc` and `.vim/...`.
 */
export type ConfigKind = 'vimrc' | 'init.vim' | 'init.lua' | 'nvim-folder' | 'vim-folder' | 'vim-home';

export interface ConfigFile {
  /** Path relative to the dropped folder (or just the file name). */
  rel: string;
  data: Uint8Array;
}

export interface ConfigCandidate {
  kind: ConfigKind;
  /** What was dropped, e.g. ".vimrc" or "nvim/". */
  name: string;
  files: ConfigFile[];
  /** The file Neovim (or the shim) loads first. */
  main: ConfigFile;
}

const HOME = '/home/user';
const NVIM_DIR = `${HOME}/.config/nvim`;
const VIMRC = `${HOME}/.vimrc`;
const VIM_DIR = `${HOME}/.vim`;

const FILE_KINDS: [RegExp, ConfigKind][] = [
  [/^[._]?vimrc$/i, 'vimrc'],
  [/^init\.vim$/i, 'init.vim'],
  [/^init\.lua$/i, 'init.lua'],
];

/** Is a dropped file a config? */
export function configKindOfFile(name: string): ConfigKind | null {
  return FILE_KINDS.find(([re]) => re.test(name))?.[1] ?? null;
}

/** Is a dropped folder a config folder? `rels` are its file paths relative to the folder. */
export function configKindOfFolder(name: string, rels: string[]): { kind: ConfigKind; main: string } | null {
  const top = new Map(rels.filter((r) => !r.includes('/')).map((r) => [r.toLowerCase(), r]));
  const nvimMain = top.get('init.lua') ?? top.get('init.vim');
  if (nvimMain) return { kind: 'nvim-folder', main: nvimMain };
  const vimMain = top.get('vimrc') ?? top.get('.vimrc') ?? top.get('_vimrc');
  if (vimMain || /^(\.vim|vimfiles)$/i.test(name)) {
    return vimMain ? { kind: 'vim-folder', main: vimMain } : null;
  }
  return null;
}

export const KIND_LABEL: Record<ConfigKind, string> = {
  vimrc: 'a Vim config',
  'init.vim': 'a Neovim config',
  'init.lua': 'a Neovim config',
  'nvim-folder': 'a Neovim config folder',
  'vim-folder': 'a Vim config folder',
  'vim-home': 'a Vim config (.vimrc and .vim folder)',
};

/** Plugin managers we can spot in config text. */
const MANAGERS: [string, RegExp][] = [
  ['lazy.nvim', /lazy\.nvim|require\s*\(?\s*["']lazy["']/],
  ['packer.nvim', /packer\.nvim|require\s*\(?\s*["']packer["']/],
  ['paq-nvim', /paq-nvim|require\s*\(?\s*["']paq["']/],
  ['vim-plug', /^\s*Plug\s+['"]|plug#begin/m],
  ['Vundle', /^\s*(Plugin|Bundle)\s+['"]|vundle#(begin|rc)/m],
  ['dein.vim', /dein#(begin|add)/],
  ['minpac', /minpac#(init|add)/],
  ['Pathogen', /pathogen#(infect|incubate)/],
  ['mini.deps', /mini\.deps|MiniDeps/],
];

export function detectPluginManagers(c: ConfigCandidate): string[] {
  const text = c.files
    .filter((f) => /\.(lua|vim)$|vimrc$/i.test(f.rel))
    .map((f) => new TextDecoder().decode(f.data))
    .join('\n');
  return MANAGERS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/** The init.vim that loads a Vim config in Neovim (`:h nvim-from-vim`). */
function vimShim(vimrc: string): string {
  return [
    '" Created by VimAnywhere: loads your Vim config in Neovim (see :h nvim-from-vim).',
    '" Edit your config with :VimAnywhereConfig.',
    'set runtimepath^=~/.vim runtimepath+=~/.vim/after',
    'let &packpath = &runtimepath',
    `source ${vimrc.replace(HOME, '~')}`,
    '',
  ].join('\n');
}

/** Config text files: Vim script, Lua and vimrc files (including Windows' _vimrc and _gvimrc). */
const TEXT_FILE = /\.(vim|lua)$|[._]?g?vimrc$/i;

/**
 * Windows configs (_vimrc, vimfiles/) usually have CRLF line endings. Neovim here runs as on Unix,
 * where a stray CR ends up in option values and mappings, so convert them like dos2unix does.
 * Binary files (anything with a NUL byte) are left alone.
 */
export function toUnixLineEndings(rel: string, data: Uint8Array): Uint8Array {
  if (!TEXT_FILE.test(rel) || !data.includes(13) || data.includes(0)) return data;
  const out = new Uint8Array(data.length);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 13 && data[i + 1] === 10) continue;
    out[n++] = data[i];
  }
  return out.subarray(0, n);
}

/** Where each kind of config is installed, and what it replaces (which gets backed up first). */
function layout(c: ConfigCandidate): { entries: PreloadEntry[]; replaces: string[] } {
  const { entries, replaces } = rawLayout(c);
  return { entries: entries.map((e) => (e.data ? { ...e, data: toUnixLineEndings(e.path, e.data) } : e)), replaces };
}

/** Where a config file (by its path in the candidate) is installed. */
export function installPath(kind: ConfigKind, rel: string): string {
  switch (kind) {
    case 'vimrc': return VIMRC;
    case 'vim-folder': return `${VIM_DIR}/${rel}`;
    case 'vim-home': return `${HOME}/${rel}`;
    case 'init.vim':
    case 'init.lua': return `${NVIM_DIR}/${kind}`;
    case 'nvim-folder': return `${NVIM_DIR}/${rel}`;
  }
}

function rawLayout(c: ConfigCandidate): { entries: PreloadEntry[]; replaces: string[] } {
  const files = c.files.map((f) => ({ path: installPath(c.kind, f.rel), data: f.data }));
  switch (c.kind) {
    case 'vimrc':
    case 'vim-folder':
    case 'vim-home': {
      const shim = { path: `${NVIM_DIR}/init.vim`, data: new TextEncoder().encode(vimShim(installPath(c.kind, c.main.rel))) };
      return { entries: [...files, shim], replaces: c.kind === 'vimrc' ? [VIMRC, NVIM_DIR] : [VIM_DIR, VIMRC, NVIM_DIR] };
    }
    case 'init.vim':
    case 'init.lua':
    case 'nvim-folder':
      return { entries: files, replaces: [NVIM_DIR] };
  }
}

/** The files to write for a config (with the init.vim shim for Vim configs), without backing anything up. */
export function configEntries(c: ConfigCandidate): PreloadEntry[] {
  return layout(c).entries;
}

/** Existing config paths that applying this candidate would replace. */
export async function existingConfig(nvim: NvimClient, c: ConfigCandidate): Promise<string[]> {
  const { replaces } = layout(c);
  return nvim.lua<string[]>(
    "return vim.tbl_filter(function(p) return vim.uv.fs_stat(p) ~= nil end, ...)",
    [replaces],
  );
}

const BACKUP_LUA = `
local paths, stamp = ...
local moved = {}
for _, p in ipairs(paths) do
  if vim.uv.fs_stat(p) then
    local dest = p .. '.backup-' .. stamp
    local ok, err = os.rename(p, dest)
    if not ok then error('could not back up ' .. p .. ': ' .. tostring(err)) end
    table.insert(moved, dest)
  end
end
return moved
`;

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Back up whatever this config replaces, then install it. Returns the backup paths. */
export async function applyConfig(nvim: NvimClient, c: ConfigCandidate): Promise<string[]> {
  const { entries, replaces } = layout(c);
  const backups = await nvim.lua<string[]>(BACKUP_LUA, [replaces, stamp()]);
  await writeIntoNvim(nvim, entries);
  return backups;
}

/** Move the current config aside (to *.backup-<time>). Returns the backup paths. */
export async function removeConfig(nvim: NvimClient): Promise<string[]> {
  return nvim.lua<string[]>(BACKUP_LUA, [[NVIM_DIR, VIMRC, VIM_DIR], stamp()]);
}
