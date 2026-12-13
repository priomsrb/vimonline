// Turning what the user brings to the import dialog (:VimOnlineConfigImport) into a config:
// pasted text (one init.lua or .vimrc), a pasted base64 .tar.gz of the config paths in their home
// folder (what the dialog's terminal command copies), or a dropped/chosen file, .tar.gz or folder.

import { readEntryTree, readHandleTree, type TreeFile } from '../files/read-tree';
import { canGunzip, gunzip, untar } from '../plugins/tar';
import type { ConfigCandidate } from './config';
import { chooseConfig } from './repo-config';

/** The kinds a single file of config text can be. */
export type TextKind = 'init.lua' | 'vimrc';

/** A gzip stream's first bytes (1f 8b 08) in base64. */
const GZIP_BASE64 = /^H4sI/;

/** Is pasted text a base64 .tar.gz (from the dialog's commands) rather than a config file? */
export function isArchiveText(text: string): boolean {
  const t = text.replace(/\s+/g, '');
  return GZIP_BASE64.test(t) && /^[A-Za-z0-9+/]+=*$/.test(t);
}

/** Lua or Vim script? From how many lines look like each. */
export function guessTextKind(text: string, fallback: TextKind = 'init.lua'): TextKind {
  const lines = text.split(/\r?\n/);
  const lua = lines.filter((l) =>
    /^\s*(local\s|--|require\s*\(?\s*["']|vim\.(opt|o|g|wo|bo|keymap|api|cmd|fn)\b|return\b|end\b|if .* then\b)/.test(l),
  ).length;
  const vim = lines.filter((l) =>
    /^\s*("|set\s|let\s|[nvxoic]?(nore)?map\s|Plug\s|Plugin\s|call\s|syntax\s|filetype\s|autocmd\s|colorscheme\s|endfunction|endif|source\s)/.test(l),
  ).length;
  if (lua === vim) return fallback;
  return lua > vim ? 'init.lua' : 'vimrc';
}

const FILE_NAME: Record<TextKind, string> = { 'init.lua': 'init.lua', vimrc: '.vimrc' };

/** One file of config text, as `kind`. */
export function candidateFromText(text: string, kind: TextKind): ConfigCandidate {
  const name = FILE_NAME[kind];
  const main = { rel: name, data: new TextEncoder().encode(text) };
  return { kind, name, files: [main], main };
}

export class ImportError extends Error {}

/** Not part of a config: macOS metadata, version control. */
const JUNK = /(^|\/)(\.git\/|\._|\.DS_Store$)/;

/**
 * A config from a folder's files (paths relative to it): the same shapes a GitHub repository can have,
 * which include a home folder's .config/nvim (or AppData/Local/nvim), .vimrc and .vim. `name` may
 * depend on where the main file was found.
 */
export function candidateFromFiles(
  name: string | ((kind: ConfigCandidate['kind'], mainPath: string) => string), all: TreeFile[],
): ConfigCandidate {
  const files = all.filter((f) => !JUNK.test(f.rel));
  const choice = chooseConfig(files.map((f) => f.rel));
  if (!choice) {
    throw new ImportError(
      `No config found in ${name} (looked for init.lua or init.vim, .vimrc or _vimrc, and a .vim or vimfiles folder).`,
    );
  }
  const byPath = new Map(files.map((f) => [f.rel, f.data]));
  const picked = choice.files.map((f) => ({ rel: f.rel, data: byPath.get(f.remote)! }));
  const main = picked.find((f) => f.rel === choice.main)!;
  const mainPath = choice.files.find((f) => f.rel === choice.main)!.remote;
  return { kind: choice.kind, name: typeof name === 'string' ? name : name(choice.kind, mainPath), files: picked, main };
}

/** A .tar.gz of a config folder (or of ~/.vimrc and ~/.vim). */
export async function candidateFromArchive(name: Parameters<typeof candidateFromFiles>[0], gz: Uint8Array): Promise<ConfigCandidate> {
  if (!canGunzip) throw new ImportError('This browser can\'t unpack .tar.gz archives. Drop or paste the init.lua or .vimrc instead.');
  let files: Map<string, Uint8Array>;
  try {
    files = untar(await gunzipPadded(gz)).files;
  } catch (e) {
    throw new ImportError(`That doesn't look like a complete archive (${e instanceof Error ? e.message : e}). Copy it again.`);
  }
  return candidateFromFiles(name, [...files].map(([rel, data]) => ({ rel, data })));
}

/**
 * Gunzip a .tar.gz that may end in zero bytes: bsdtar (macOS, Windows) pads its compressed output to
 * a whole 10 KiB block, and DecompressionStream rejects anything after the gzip stream. The stream's
 * own last bytes (its length, mod 2^32) can be zeros too, so put back up to 8 of them until it reads.
 */
async function gunzipPadded(gz: Uint8Array): Promise<Uint8Array> {
  const read = (n: number) => gunzip(new Blob([gz.subarray(0, n) as BlobPart]).stream());
  try {
    return await read(gz.length);
  } catch (e) {
    let end = gz.length;
    while (end > 0 && gz[end - 1] === 0) end--;
    if (end === gz.length) throw e;
    for (let n = end; n <= Math.min(end + 8, gz.length); n++) {
      try { return await read(n); } catch { /* not the end yet */ }
    }
    throw e;
  }
}

/**
 * What a pasted archive holds, as the confirmation dialog names it: where in the home folder its
 * config came from ("~/.config/nvim", "~/.vimrc and ~/.vim").
 */
function homeLabel(kind: ConfigCandidate['kind'], mainPath: string): string {
  const dir = mainPath.includes('/') ? mainPath.slice(0, mainPath.lastIndexOf('/')) : '';
  if (kind === 'vim-home') {
    const vimDir = /^_/.test(mainPath) ? 'vimfiles' : '.vim';
    return `~/${mainPath} and ~/${vimDir}`;
  }
  return dir ? `~/${dir}` : `~/${mainPath}`;
}

/** Pasted base64 of a .tar.gz. */
export function candidateFromArchiveText(text: string): Promise<ConfigCandidate> {
  const bin = atob(text.replace(/\s+/g, ''));
  const gz = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
  return candidateFromArchive(homeLabel, gz);
}

export type Dropped =
  /** A folder or archive. */
  | { type: 'config'; candidate: ConfigCandidate }
  /** One file of text: shown for the user to check, with what it looks like (`named` if its name says). */
  | { type: 'text'; name: string; text: string; kind: TextKind; named: boolean };

const ARCHIVE_NAME = /\.(tar\.gz|tgz)$/i;
const CONFIG_FILE: [RegExp, TextKind][] = [
  [/^[._]?g?vimrc$/i, 'vimrc'],
  [/^init\.vim$/i, 'vimrc'],
  [/^init\.lua$/i, 'init.lua'],
];

/** A file the user dropped or chose. */
export async function readDroppedFile(name: string, data: Uint8Array): Promise<Dropped> {
  if (ARCHIVE_NAME.test(name)) return { type: 'config', candidate: await candidateFromArchive(name, data) };
  if (data.includes(0)) throw new ImportError(`${name} isn't a text file.`);
  const text = new TextDecoder().decode(data);
  const named = CONFIG_FILE.find(([re]) => re.test(name))?.[1];
  return { type: 'text', name, text, kind: named ?? guessTextKind(text, /\.vim$/i.test(name) ? 'vimrc' : 'init.lua'), named: !!named };
}

/** A dropped folder. */
export async function readDroppedFolder(
  handle: FileSystemDirectoryHandle | null,
  entry: FileSystemDirectoryEntry | null,
): Promise<ConfigCandidate> {
  const name = (handle?.name ?? entry?.name ?? 'folder') + '/';
  const files = handle ? await readHandleTree(handle) : await readEntryTree(entry!);
  return candidateFromFiles(name, files);
}
