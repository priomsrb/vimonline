// Samsung's tablet keyboards send Esc as Android's Back: the page never sees an Escape key, and Back leaves the
// editor. Once the editor sees a physical keyboard on Android, a CloseWatcher takes Back (the gesture and the
// button, not the toolbar's) and it's sent as Esc. Without a physical keyboard Back stays Back.

/** Chrome 120+ (not in TypeScript's DOM types yet). */
interface CloseWatcher {
  onclose: (() => void) | null;
}
declare const CloseWatcher: { new (): CloseWatcher } | undefined;

export class BackAsEscape {
  private watcher: CloseWatcher | null = null;

  constructor(private readonly escape: () => void) {}

  /** Take Back as Esc from now on (again, if Chrome refused to re-arm without a keystroke). */
  enable(): void {
    if (this.watcher || typeof CloseWatcher === 'undefined') return;
    try {
      const watcher = new CloseWatcher();
      watcher.onclose = () => {
        this.watcher = null;
        this.escape();
        this.enable();
      };
      this.watcher = watcher;
    } catch {
      // not allowed now: the next keystroke tries again
    }
  }
}
