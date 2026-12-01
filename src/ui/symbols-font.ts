// Nerd Font icons (file types, git signs, dashboards, status lines) for everyone, whatever fonts
// they have installed. The icons live in Unicode's private use areas, which ordinary fonts leave
// empty (they show as blocks). "Symbols Nerd Font Mono" has only those icons, sized to one cell, and
// sits in the font list after the user's 'guifont' and the default fonts: a Nerd Font the user set
// in 'guifont' still wins, and ordinary text never comes from it.
//
// It comes from jsDelivr (Nerd Fonts' own release files, MIT licensed; 1.3 MB with Brotli), loaded
// in the background once Neovim is up and repainted when it arrives. The service worker keeps it
// with the app's offline files (src/pwa/sw.js), so once the app works offline, so do the icons.
// Powerline separators don't come from it: the renderer draws them to fill the cell.

/** The family name the renderer's font list uses (see DEFAULT_FONT). */
export const SYMBOLS_FAMILY = 'VimAnywhere Nerd Symbols';

/** Versioned, so it never changes. scripts/vite-sw.mjs reads this line for the service worker. */
export const SYMBOLS_FONT_URL = 'https://cdn.jsdelivr.net/gh/ryanoasis/nerd-fonts@v3.4.0/patched-fonts/NerdFontsSymbolsOnly/SymbolsNerdFontMono-Regular.ttf';

/** Where Nerd Fonts put their icons: the private use areas, plus a few standard symbols. */
const RANGES = 'U+23FB-23FE, U+2665, U+26A1, U+2B58, U+E000-F8FF, U+F0000-FFFFD';

let loading: Promise<boolean> | null = null;

/** Load the font once; resolves true when it's ready to draw with. */
export function loadSymbolsFont(): Promise<boolean> {
  if (loading) return loading;
  if (typeof FontFace === 'undefined' || !('fonts' in document)) return (loading = Promise.resolve(false));
  const face = new FontFace(SYMBOLS_FAMILY, `url("${SYMBOLS_FONT_URL}")`, { unicodeRange: RANGES });
  loading = face.load().then(
    (f) => {
      document.fonts.add(f);
      return true;
    },
    (e: unknown) => {
      console.warn('[vimanywhere] Nerd Font symbols unavailable (icons show as blocks):', e);
      return false;
    },
  );
  return loading;
}
