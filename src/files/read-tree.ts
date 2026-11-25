// Read a dropped folder into memory: works with File System Access handles (Chromium) and
// with the older FileSystemEntry API (Firefox, Safari).

import { FOLDER_LIMITS } from '../storage/disk-links';

export interface TreeFile {
  rel: string;
  data: Uint8Array;
}

export async function readHandleTree(dir: FileSystemDirectoryHandle): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const walk = async (d: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    for await (const entry of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
      if (out.length >= FOLDER_LIMITS.maxFiles) return;
      if (entry.kind === 'directory') {
        if (!FOLDER_LIMITS.skipDirs.has(entry.name)) await walk(entry as FileSystemDirectoryHandle, `${prefix}${entry.name}/`);
        continue;
      }
      const file = await (entry as FileSystemFileHandle).getFile();
      if (file.size <= FOLDER_LIMITS.maxFileBytes) {
        out.push({ rel: prefix + entry.name, data: new Uint8Array(await file.arrayBuffer()) });
      }
    }
  };
  await walk(dir, '');
  return out;
}

export async function readEntryTree(dir: FileSystemDirectoryEntry): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const walk = async (d: FileSystemDirectoryEntry, prefix: string): Promise<void> => {
    const reader = d.createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return;
      for (const e of batch) {
        if (out.length >= FOLDER_LIMITS.maxFiles) return;
        if (e.isDirectory) {
          if (!FOLDER_LIMITS.skipDirs.has(e.name)) await walk(e as FileSystemDirectoryEntry, `${prefix}${e.name}/`);
          continue;
        }
        const file = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
        if (file.size <= FOLDER_LIMITS.maxFileBytes) {
          out.push({ rel: prefix + e.name, data: new Uint8Array(await file.arrayBuffer()) });
        }
      }
    }
  };
  await walk(dir, '');
  return out;
}
