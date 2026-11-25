// Routes filesystem changes reported by the Neovim worker to where they're persisted:
// /home/user/** → IndexedDB (HomeStore), /disk/** → the user's disk (DiskLinks).

import type { FsOp } from '../nvim/shared';
import type { DiskLinks } from './disk-links';
import type { HomeStore } from './home-store';

const HOME = '/home/user/';

export class FsSync {
  /** Disk writes are async and must stay in order. */
  private diskQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly home: HomeStore,
    private readonly disk: DiskLinks,
    private readonly onError: (message: string) => void,
  ) {}

  apply(c: FsOp): void {
    const inHome = (p: string) => p.startsWith(HOME);
    const onDisk = (p: string) => this.disk.owns(p);

    switch (c.op) {
      case 'write':
        if (inHome(c.path)) this.home.writeFile(c.path, c.data, c.mtime);
        else if (onDisk(c.path)) this.toDisk(`save ${c.path}`, () => this.disk.write(c.path, c.data));
        break;
      case 'mkdir':
        if (inHome(c.path)) this.home.mkdir(c.path);
        else if (onDisk(c.path)) this.toDisk(`create ${c.path}`, () => this.disk.mkdir(c.path));
        break;
      case 'unlink':
      case 'rmdir':
        if (inHome(c.path)) this.home.remove(c.path);
        else if (onDisk(c.path)) this.toDisk(`delete ${c.path}`, () => this.disk.remove(c.path));
        break;
      case 'rename': {
        const { path: from, to, data } = c;
        if (inHome(from) && inHome(to)) {
          if (data) { this.home.writeFile(to, data); this.home.remove(from); }
          else this.home.moveDir(from, to);
          break;
        }
        if (onDisk(from) || onDisk(to)) {
          this.toDisk(`move ${from}`, () => this.disk.rename(from, to, onDisk(to) ? data : undefined));
        }
        if (inHome(to) && data) this.home.writeFile(to, data);
        if (inHome(from)) {
          if (data) this.home.remove(from);
          else this.home.removeTree(from); // directory moved out of home: drop it from storage
        }
        break;
      }
    }
  }

  /** Resolves when pending browser-storage and disk writes are done. */
  async flush(): Promise<void> {
    await Promise.all([this.home.flush(), this.diskQueue]);
  }

  private toDisk(what: string, fn: () => Promise<void>): void {
    this.diskQueue = this.diskQueue.then(fn).catch((e) => {
      console.error(`could not ${what}`, e);
      this.onError(`Could not ${what} on disk: ${e?.message ?? e}`);
    });
  }
}
