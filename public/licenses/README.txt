Third-party software in Vim Online
==================================

Vim Online's own code is under the MIT license (see LICENSE in the source repository,
https://github.com/priomsrb/vimonline). It serves and runs the following software, which keeps
its own license.

Neovim
------
The editor itself: Neovim's official nightly wasm32-emscripten build (nvim.wasm, nvim.js) and its
runtime files, unmodified apart from how they are packaged for download.
Copyright Neovim contributors. Apache License 2.0, except for parts contributed under the Vim
license. Full text, including the licenses of the libraries Neovim includes (Lua, libuv, luv,
LPeg, tree-sitter, libvterm, libmpack, xdiff, unibilium and others): neovim.txt
Source: https://github.com/neovim/neovim
Some runtime files carry their own license in their header.

Two of the libraries statically linked into nvim.wasm are under the GNU LGPL: unibilium (LGPL-3.0)
and xdiff (LGPL-2.1). Their complete source, with the source and build scripts needed to rebuild
nvim.wasm with a modified copy of either, is Neovim's source at the commit this build was made from:
https://github.com/neovim/neovim (the exact build and commit are recorded in nvim.lock.json in Vim
Online's repository). xdiff is in Neovim's src/xdiff/; unibilium is downloaded by Neovim's build
(cmake.deps/deps.txt). Neovim's build documentation explains how to build the wasm32-emscripten
target. Vim Online serves that build unmodified.

Also compiled into Neovim's wasm build and not listed in neovim.txt:
- utf8proc: MIT license (and the Unicode data license for its tables).
  https://github.com/JuliaStrings/utf8proc/blob/master/LICENSE.md
- tree-sitter parsers for C, Lua, Vim script, Vim help, queries, Markdown and diff: MIT license.
  https://github.com/tree-sitter-grammars
- Emscripten runtime (in nvim.js): MIT license.
  https://github.com/emscripten-core/emscripten/blob/main/LICENSE

Octicons
--------
The GitHub mark on the about page's "GitHub" button (inline SVG). MIT license,
Copyright GitHub Inc. https://github.com/primer/octicons/blob/main/LICENSE

fflate
------
Gunzips Neovim's runtime files in the page (fflate.js). MIT license. Full text: fflate.txt
Source: https://github.com/101arrowz/fflate

Symbols Nerd Font
-----------------
Icon font downloaded from jsDelivr after startup (not part of this site's files; kept in the
offline cache). Nerd Fonts, MIT license; the icons come from projects under their own licenses
(MIT, SIL OFL 1.1, CC BY 4.0, Apache 2.0).
https://github.com/ryanoasis/nerd-fonts/blob/master/LICENSE
