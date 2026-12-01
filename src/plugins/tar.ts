// Reading the .tar.gz archives GitHub makes of a commit (`git archive` output): ustar entries,
// pax headers for long names, and a pax global header whose comment is the commit id.

export interface Tarball {
  /** Regular files, by path, without the archive's top-level `<repo>-<sha>/` directory. */
  files: Map<string, Uint8Array>;
  /** Symbolic links in the archive, already resolved to the file they point at where possible. */
  links: number;
  /** The pax global header's comment: `git archive` puts the commit id there. */
  comment: string | null;
}

/** Can this browser unpack .tar.gz (DecompressionStream: Chrome 80, Firefox 113, Safari 16.4)? */
export const canGunzip = typeof DecompressionStream !== 'undefined';

export async function gunzip(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const out = body.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

const decoder = new TextDecoder();

function cString(buf: Uint8Array, start: number, length: number): string {
  let end = start;
  while (end < start + length && buf[end] !== 0) end++;
  return decoder.decode(buf.subarray(start, end));
}

function numberField(buf: Uint8Array, start: number, length: number): number {
  // Base-256 (high bit set) for values too big for octal.
  if (buf[start] & 0x80) {
    let n = buf[start] & 0x7f;
    for (let i = start + 1; i < start + length; i++) n = n * 256 + buf[i];
    return n;
  }
  const text = cString(buf, start, length).trim();
  return text ? parseInt(text, 8) : 0;
}

/** pax records: "<length> <key>=<value>\n", the length counting the whole record in bytes. */
function paxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    let space = i;
    while (space < data.length && data[space] !== 0x20) space++;
    const length = parseInt(decoder.decode(data.subarray(i, space)), 10);
    if (!(length > 0)) break;
    const record = decoder.decode(data.subarray(space + 1, i + length - 1));
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += length;
  }
  return out;
}

/** Strip the top-level directory and normalise; null for paths that escape or are empty. */
function cleanPath(path: string): string | null {
  const parts = path.split('/').slice(1).filter((p) => p && p !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/');
}

function resolveLink(from: string, target: string): string | null {
  if (target.startsWith('/')) return null;
  const parts = from.split('/').slice(0, -1);
  for (const p of target.split('/')) {
    if (p === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

export function untar(buf: Uint8Array): Tarball {
  const files = new Map<string, Uint8Array>();
  const links = new Map<string, string>();
  let comment: string | null = null;
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let longLink: string | null = null;

  for (let i = 0; i + 512 <= buf.length; ) {
    if (buf[i] === 0 && buf.subarray(i, i + 512).every((b) => b === 0)) break; // end of archive
    const size = numberField(buf, i + 124, 12);
    const type = String.fromCharCode(buf[i + 156] || 0x30);
    const ustar = cString(buf, i + 257, 6).startsWith('ustar');
    const prefix = ustar ? cString(buf, i + 345, 155) : '';
    const name = cString(buf, i + 0, 100);
    const linkName = cString(buf, i + 157, 100);
    const start = i + 512;
    if (start + size > buf.length) throw new Error('truncated archive');
    const data = buf.subarray(start, start + size);
    i = start + Math.ceil(size / 512) * 512;

    if (type === 'g') {
      comment = paxRecords(data).comment ?? comment;
      continue;
    }
    if (type === 'x') { pax = paxRecords(data); continue; }
    if (type === 'L') { longName = cString(data, 0, data.length); continue; }
    if (type === 'K') { longLink = cString(data, 0, data.length); continue; }

    const fullName = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const target = pax.linkpath ?? longLink ?? linkName;
    pax = {};
    longName = longLink = null;
    const path = cleanPath(fullName);
    if (!path) continue;
    if (type === '0' || type === '7') files.set(path, data);
    else if (type === '2') links.set(path, target);
    // Directories are implied by their files; hard links, devices and FIFOs don't occur in git.
  }

  // A link to another file in the repository gets that file's contents (followed a few levels).
  for (const [path, target] of links) {
    let to: string | null = resolveLink(path, target);
    for (let hops = 0; to && links.has(to) && hops < 8; hops++) to = resolveLink(to, links.get(to)!);
    const data = to ? files.get(to) : undefined;
    if (data) files.set(path, data);
  }
  return { files, links: links.size, comment };
}
