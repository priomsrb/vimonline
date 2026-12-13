// The terminal commands the import dialog (import-ui.ts) offers for copying a config to the
// clipboard. No imports: the tests run these commands for real.

export type Os = 'mac' | 'windows' | 'linux';
export type Flavor = 'nvim' | 'vim';

export const OS_LABEL: Record<Os, string> = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };
export const FLAVOR_LABEL: Record<Flavor, string> = { nvim: 'Neovim', vim: 'Vim' };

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
/** Leave out of the archive: history, and plugins vim-plug installs again. */
const EXCLUDE = '--exclude .git';
const EXCLUDE_VIM = '--exclude .git --exclude plugged';

/**
 * The commands that copy a config: `folder` copies the whole config as a base64 .tar.gz, `file` the
 * main file as text. `tar -h` follows symbolic links (dotfiles managers link the config in).
 */
export function copyCommands(os: Os, flavor: Flavor): { folder: string; file: string; fileName: string } {
  if (os === 'windows') {
    const tgz = flavor === 'nvim' ? '$env:TEMP\\nvim.tgz' : '$env:TEMP\\vim.tgz';
    const tar = flavor === 'nvim'
      ? `tar -czhf "${tgz}" -C "$env:LOCALAPPDATA\\nvim" ${EXCLUDE} .`
      : `tar -czhf "${tgz}" -C "$HOME" ${EXCLUDE_VIM} ./_vimrc ./vimfiles`;
    const file = flavor === 'nvim' ? '"$env:LOCALAPPDATA\\nvim\\init.lua"' : '"$HOME\\_vimrc"';
    return {
      folder: `${tar}; [Convert]::ToBase64String([IO.File]::ReadAllBytes("${tgz}")) | Set-Clipboard`,
      file: `Get-Content -Raw ${file} | Set-Clipboard`,
      fileName: flavor === 'nvim' ? 'init.lua' : '_vimrc',
    };
  }
  const copy = os === 'mac' ? 'pbcopy' : LINUX_COPY;
  const tar = flavor === 'nvim'
    ? `tar -czhf - -C ~/.config/nvim ${EXCLUDE} .`
    : `tar -czhf - -C ~ ${EXCLUDE_VIM} ./.vimrc ./.vim`;
  const file = flavor === 'nvim' ? '~/.config/nvim/init.lua' : '~/.vimrc';
  return {
    folder: `${tar} | base64 | ${copy}`,
    file: `${copy} < ${file}`,
    fileName: flavor === 'nvim' ? 'init.lua' : '.vimrc',
  };
}
