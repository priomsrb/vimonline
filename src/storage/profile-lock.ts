// One editor per profile: two tabs or windows on the same profile would both write its ~ and
// session, and the last write would win. The page holds a Web Lock for its profile while it runs;
// another page waits for it, and can ask for it ("Use it here"): the holder saves, stops, and
// lets go. The browser releases the lock by itself when a page closes or crashes.
//
// A holder that doesn't answer (a frozen or stuck tab) has the lock taken from it after
// TAKE_OVER_WAIT_MS; it finds out when it runs again and stops without saving.

/** How long a reload's new page waits for the old one to let go before saying another page has it. */
const BUSY_AFTER_MS = 1000;
/** How long the holder gets to save and let go before the lock is taken from it. */
const TAKE_OVER_WAIT_MS = 5000;

type Message = { type: 'take-over' };

export class ProfileLock {
  /** Web Locks are in every current browser; without them, pages don't coordinate (as before). */
  static readonly supported = typeof navigator !== 'undefined' && !!navigator.locks && typeof BroadcastChannel !== 'undefined';

  /**
   * Another page wants the profile. `stolen`: it already took the lock (this page didn't answer in
   * time), so saving now would overwrite what that page writes. Otherwise save, then resolve; the
   * lock is let go after (or after TAKE_OVER_WAIT_MS, whichever is first).
   */
  onRequested: (stolen: boolean) => Promise<void> | void = () => {};

  private readonly name: string;
  private readonly channel: BroadcastChannel;
  private held = false;
  private release: (() => void) | null = null;
  private waiting: AbortController | null = null;
  private stealTimer = 0;
  private granted: (() => void) | null = null;
  private handingOver = false;

  constructor(profileId: string) {
    this.name = `vimonline.profile@${profileId}`;
    this.channel = new BroadcastChannel(this.name);
    this.channel.onmessage = (ev: MessageEvent<Message>) => {
      if (ev.data?.type === 'take-over' && this.held) void this.handOver();
    };
  }

  /**
   * Resolves once this page holds the profile. If another page has it, `onBusy` is called (after a
   * moment, so a reload doesn't flash it while the old page lets go) and this keeps waiting: until
   * that page closes or `takeOver()` gets it.
   */
  acquire(onBusy: () => void): Promise<void> {
    return new Promise((resolve) => {
      const busy = setTimeout(onBusy, BUSY_AFTER_MS);
      this.granted = () => {
        clearTimeout(busy);
        clearTimeout(this.stealTimer);
        this.granted = null;
        resolve();
      };
      this.waiting = new AbortController();
      this.request({ signal: this.waiting.signal });
    });
  }

  /** Ask the page holding the profile to save and let go; take it anyway if it doesn't answer. */
  takeOver(): void {
    if (this.held) return;
    this.channel.postMessage({ type: 'take-over' } satisfies Message);
    clearTimeout(this.stealTimer);
    this.stealTimer = window.setTimeout(() => {
      if (this.held) return;
      this.waiting?.abort();
      this.request({ steal: true });
    }, TAKE_OVER_WAIT_MS);
  }

  private request(options: LockOptions): void {
    navigator.locks.request(this.name, options, () => {
      this.held = true;
      this.waiting = null;
      this.granted?.();
      return new Promise<void>((r) => { this.release = r; });
    }).catch((e: unknown) => {
      // Aborted while waiting (we stole it instead): nothing to do.
      if (!this.held) return;
      // Stolen from us: another page has it now.
      this.held = false;
      this.release = null;
      console.warn('another page took over this profile', e);
      void this.onRequested(true);
    });
  }

  private async handOver(): Promise<void> {
    if (this.handingOver) return;
    this.handingOver = true;
    try {
      await Promise.race([this.onRequested(false), new Promise((r) => setTimeout(r, TAKE_OVER_WAIT_MS - 500))]);
    } catch (e) {
      console.error('saving before handing over failed', e);
    }
    this.held = false;
    this.handingOver = false;
    this.release?.();
    this.release = null;
  }
}
