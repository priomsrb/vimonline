// The terminal command the import dialog (import-ui.ts) offers for copying a config to the
// clipboard. No imports: the tests run these commands for real.

export type Os = 'mac' | 'windows' | 'linux';

export const OS_LABEL: Record<Os, string> = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };

/** The platform this browser runs on. Phones and tablets get macOS: there's no terminal there anyway. */
export function detectOs(): Os {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const p = `${nav.userAgentData?.platform ?? ''} ${navigator.platform} ${navigator.userAgent}`;
  if (/android|iphone|ipad/i.test(p)) return 'mac';
  if (/win/i.test(p)) return 'windows';
  if (/linux|cros|x11|bsd/i.test(p)) return 'linux';
  return 'mac';
}

/** Copies stdin to the clipboard on Linux: Wayland's wl-copy, else X11's xclip (works in any shell). */
const LINUX_COPY = `sh -c 'wl-copy || xclip -selection clipboard'`;
/** What the command prints once the config is on the clipboard. */
export const COPIED_MESSAGE = 'Copied your config to the clipboard. Now paste it in Vim Online.';

/** Leave out of the archive: history, and plugins vim-plug installs again. */
const EXCLUDE = '--exclude .git --exclude plugged';

/**
 * The command that copies the user's config as a base64 .tar.gz of their home folder's Neovim and
 * Vim config paths, whichever exist (tar skips the others; its complaints about them are hidden).
 * The importer prefers Neovim's. Once the copy works, it says so ("now paste it"); a pipeline's
 * status is its last command's, so that's the clipboard tool, not tar (which fails for the paths
 * that don't exist). `tar -h` follows symbolic links (dotfiles managers link the config in).
 */
export function copyCommand(os: Os): string {
  if (os === 'windows') {
    const tgz = '$env:TEMP\\vim-config.tgz';
    return `tar -czhf "${tgz}" -C "$HOME" ${EXCLUDE} ./AppData/Local/nvim ./_vimrc ./vimfiles 2>$null; `
      + `[Convert]::ToBase64String([IO.File]::ReadAllBytes("${tgz}")) | Set-Clipboard; `
      // Windows PowerShell 5 has no &&.
      + `if ($?) { "${COPIED_MESSAGE}" }`;
  }
  const copy = os === 'mac' ? 'pbcopy' : LINUX_COPY;
  return `tar -czhf - -C ~ ${EXCLUDE} ./.config/nvim ./.vimrc ./.vim 2>/dev/null | base64 | ${copy} && echo "${COPIED_MESSAGE}"`;
}
