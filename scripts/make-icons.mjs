// Draws the app icons into public/icons/ (run by hand: node scripts/make-icons.mjs).
// No image libraries: shapes are rasterized here with 4x4 supersampling and written as PNG.
// The design: a dark rounded square, a green "V" and a block cursor, like a Vim screen.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
mkdirSync(out, { recursive: true });

const BG = [0x1e, 0x1e, 0x1e];
const GREEN = [0x4a, 0xc2, 0x6b];
const CURSOR = [0xd4, 0xd4, 0xd4];

// Shapes in a 0..1 unit square. `pad` shrinks the art for maskable icons (safe zone is 80%).
function shapes(pad) {
  const s = (v) => pad + v * (1 - 2 * pad);
  return {
    // "V": two thick strokes meeting at the bottom.
    v: [
      [s(0.2), s(0.24), s(0.5), s(0.74)],
      [s(0.8), s(0.24), s(0.5), s(0.74)],
    ],
    stroke: 0.13 * (1 - 2 * pad),
    cursor: [s(0.66), s(0.7), s(0.84), s(0.8)],
  };
}

function distToSegment(px, py, [ax, ay, bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function insideRoundedSquare(x, y, r) {
  const cx = Math.min(Math.max(x, r), 1 - r), cy = Math.min(Math.max(y, r), 1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

function color(x, y, { maskable }) {
  if (!maskable && !insideRoundedSquare(x, y, 0.18)) return null;
  const sh = shapes(maskable ? 0.12 : 0);
  if (sh.v.some((seg) => distToSegment(x, y, seg) <= sh.stroke / 2)) return GREEN;
  const [x0, y0, x1, y1] = sh.cursor;
  if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return CURSOR;
  return BG;
}

function render(size, opts) {
  const SS = 4;
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = color((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size, opts);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; a++;
        }
      }
      const i = (y * size + x) * 4;
      if (a) { px[i] = r / a; px[i + 1] = g / a; px[i + 2] = b / a; }
      px[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return png(size, px);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function svg() {
  const sh = shapes(0);
  const n = (v) => +(v * 100).toFixed(2);
  const lines = sh.v.map(([ax, ay, bx, by]) => `M${n(ax)} ${n(ay)}L${n(bx)} ${n(by)}`).join('');
  const [x0, y0, x1, y1] = sh.cursor;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" rx="18" fill="#1e1e1e"/>
<path d="${lines}" stroke="#4ac26b" stroke-width="${n(sh.stroke)}" stroke-linecap="round" fill="none"/>
<rect x="${n(x0)}" y="${n(y0)}" width="${n(x1 - x0)}" height="${n(y1 - y0)}" fill="#d4d4d4"/>
</svg>
`;
}

writeFileSync(join(out, 'icon-192.png'), render(192, { maskable: false }));
writeFileSync(join(out, 'icon-512.png'), render(512, { maskable: false }));
writeFileSync(join(out, 'maskable-512.png'), render(512, { maskable: true }));
writeFileSync(join(out, 'apple-touch-icon.png'), render(180, { maskable: true }));
writeFileSync(join(out, 'icon.svg'), svg());
console.log('make-icons: wrote public/icons/');
