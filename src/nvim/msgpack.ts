// Minimal msgpack codec for Neovim's RPC protocol.
// Decoding is incremental: decode() returns undefined when the buffer holds an incomplete value.

/** Neovim's Buffer/Window/Tabpage handles arrive as msgpack ext types. */
export class ExtHandle {
  constructor(readonly type: number, readonly data: Uint8Array) {}
  /** Handle id (ext payload is itself a msgpack integer). */
  get id(): number {
    const d = new Decoder();
    d.feed(this.data);
    return d.next() as number;
  }
}

export class Decoder {
  /** Bytes [pos, len) are received but not decoded yet; the rest of buf is spare room. */
  private buf = new Uint8Array(0);
  private view = new DataView(this.buf.buffer);
  private len = 0;
  private pos = 0;
  private readonly text = new TextDecoder();
  /**
   * Where the next value ends is found first, without decoding, and incrementally: a big message
   * arrives in many small stdout chunks (4 KiB), and decoding it from the start after each one was
   * quadratic (seconds for a 100 000-line paste). Values still to skip, and where to resume.
   */
  private scanLeft = 0;
  private scanPos = 0;

  feed(chunk: Uint8Array): void {
    if (this.len + chunk.length > this.buf.length) {
      const rest = this.len - this.pos;
      const need = rest + chunk.length;
      if (need <= this.buf.length / 2) {
        // Plenty of room once the decoded bytes are dropped.
        this.buf.copyWithin(0, this.pos, this.len);
      } else {
        const grown = new Uint8Array(Math.max(need * 2, 4096));
        grown.set(this.buf.subarray(this.pos, this.len));
        this.buf = grown;
        this.view = new DataView(grown.buffer);
      }
      this.scanPos -= this.pos;
      this.len = rest;
      this.pos = 0;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
  }

  /** Next complete value, or undefined if more bytes are needed. */
  next(): unknown | undefined {
    if (this.pos >= this.len) return undefined;
    if (this.scanLeft === 0) {
      this.scanLeft = 1;
      this.scanPos = this.pos;
    }
    if (!this.scan()) return undefined;
    // Complete: decoding can't run out of bytes now.
    const end = this.scanPos;
    const value = this.read();
    this.pos = end;
    return value;
  }

  /** Skip over complete values from scanPos; true once the value that started at pos is whole. */
  private scan(): boolean {
    const b = this.buf;
    const end = this.len;
    let p = this.scanPos;
    let left = this.scanLeft;
    const size = (k: number): number => {
      if (p + 1 + k > end) return -1;
      if (k === 1) return b[p + 1];
      if (k === 2) return (b[p + 1] << 8) | b[p + 2];
      return ((b[p + 1] << 24) | (b[p + 2] << 16) | (b[p + 3] << 8) | b[p + 4]) >>> 0;
    };
    while (left > 0 && p < end) {
      const t = b[p];
      let head = 1, skip = 0, kids = 0, n = 0;
      if (t <= 0x7f || t >= 0xe0 || t === 0xc0 || t === 0xc2 || t === 0xc3) { /* one byte */ }
      else if ((t & 0xf0) === 0x80) kids = (t & 0x0f) * 2;
      else if ((t & 0xf0) === 0x90) kids = t & 0x0f;
      else if ((t & 0xe0) === 0xa0) skip = t & 0x1f;
      else {
        switch (t) {
          case 0xc4: case 0xd9: head = 2; skip = n = size(1); break;
          case 0xc5: case 0xda: head = 3; skip = n = size(2); break;
          case 0xc6: case 0xdb: head = 5; skip = n = size(4); break;
          case 0xc7: head = 2; n = size(1); skip = n + 1; break;
          case 0xc8: head = 3; n = size(2); skip = n + 1; break;
          case 0xc9: head = 5; n = size(4); skip = n + 1; break;
          case 0xca: case 0xce: case 0xd2: skip = 4; break;
          case 0xcb: case 0xcf: case 0xd3: skip = 8; break;
          case 0xcc: case 0xd0: skip = 1; break;
          case 0xcd: case 0xd1: skip = 2; break;
          case 0xd4: skip = 2; break;
          case 0xd5: skip = 3; break;
          case 0xd6: skip = 5; break;
          case 0xd7: skip = 9; break;
          case 0xd8: skip = 17; break;
          case 0xdc: head = 3; kids = n = size(2); break;
          case 0xdd: head = 5; kids = n = size(4); break;
          case 0xde: head = 3; n = size(2); kids = n * 2; break;
          case 0xdf: head = 5; n = size(4); kids = n * 2; break;
          default: throw new Error(`msgpack: unknown type byte 0x${t.toString(16)}`);
        }
        if (n < 0) break; // length not here yet
      }
      if (p + head + skip > end) break;
      p += head + skip;
      left += kids - 1;
    }
    this.scanPos = p;
    this.scanLeft = left;
    return left === 0;
  }

  private need(n: number): void {
    if (this.pos + n > this.len) throw new Error('msgpack: truncated value');
  }

  private bytes(n: number): Uint8Array {
    this.need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  private str(n: number): string {
    return this.text.decode(this.bytes(n));
  }

  private u8(): number { this.need(1); return this.buf[this.pos++]; }
  private u16(): number { this.need(2); const v = this.view.getUint16(this.pos); this.pos += 2; return v; }
  private u32(): number { this.need(4); const v = this.view.getUint32(this.pos); this.pos += 4; return v; }
  private i8(): number { this.need(1); const v = this.view.getInt8(this.pos); this.pos += 1; return v; }
  private i16(): number { this.need(2); const v = this.view.getInt16(this.pos); this.pos += 2; return v; }
  private i32(): number { this.need(4); const v = this.view.getInt32(this.pos); this.pos += 4; return v; }
  private u64(): number { this.need(8); const v = this.view.getBigUint64(this.pos); this.pos += 8; return Number(v); }
  private i64(): number { this.need(8); const v = this.view.getBigInt64(this.pos); this.pos += 8; return Number(v); }
  private f32(): number { this.need(4); const v = this.view.getFloat32(this.pos); this.pos += 4; return v; }
  private f64(): number { this.need(8); const v = this.view.getFloat64(this.pos); this.pos += 8; return v; }

  private array(n: number): unknown[] {
    const a = new Array(n);
    for (let i = 0; i < n; i++) a[i] = this.read();
    return a;
  }

  private map(n: number): Record<string, unknown> {
    const m: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      const k = this.read();
      m[String(k)] = this.read();
    }
    return m;
  }

  private ext(n: number): ExtHandle {
    const type = this.i8();
    return new ExtHandle(type, this.bytes(n).slice());
  }

  private read(): unknown {
    const t = this.u8();
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 0x100;
    if ((t & 0xf0) === 0x80) return this.map(t & 0x0f);
    if ((t & 0xf0) === 0x90) return this.array(t & 0x0f);
    if ((t & 0xe0) === 0xa0) return this.str(t & 0x1f);
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return this.bytes(this.u8()).slice();
      case 0xc5: return this.bytes(this.u16()).slice();
      case 0xc6: return this.bytes(this.u32()).slice();
      case 0xc7: return this.ext(this.u8());
      case 0xc8: return this.ext(this.u16());
      case 0xc9: return this.ext(this.u32());
      case 0xca: return this.f32();
      case 0xcb: return this.f64();
      case 0xcc: return this.u8();
      case 0xcd: return this.u16();
      case 0xce: return this.u32();
      case 0xcf: return this.u64();
      case 0xd0: return this.i8();
      case 0xd1: return this.i16();
      case 0xd2: return this.i32();
      case 0xd3: return this.i64();
      case 0xd4: return this.ext(1);
      case 0xd5: return this.ext(2);
      case 0xd6: return this.ext(4);
      case 0xd7: return this.ext(8);
      case 0xd8: return this.ext(16);
      case 0xd9: return this.str(this.u8());
      case 0xda: return this.str(this.u16());
      case 0xdb: return this.str(this.u32());
      case 0xdc: return this.array(this.u16());
      case 0xdd: return this.array(this.u32());
      case 0xde: return this.map(this.u16());
      case 0xdf: return this.map(this.u32());
    }
    throw new Error(`msgpack: unknown type byte 0x${t.toString(16)}`);
  }
}

export function encode(value: unknown): Uint8Array {
  const out: number[] = [];
  const text = new TextEncoder();
  const u16 = (n: number) => out.push(n >> 8, n & 0xff);
  const u32 = (n: number) => out.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  const write = (v: unknown): void => {
    if (v === null || v === undefined) { out.push(0xc0); return; }
    if (v === true) { out.push(0xc3); return; }
    if (v === false) { out.push(0xc2); return; }
    if (typeof v === 'number') {
      if (Number.isInteger(v)) {
        if (v >= 0) {
          if (v < 0x80) out.push(v);
          else if (v < 0x100) out.push(0xcc, v);
          else if (v < 0x10000) { out.push(0xcd); u16(v); }
          else if (v < 0x100000000) { out.push(0xce); u32(v); }
          else { out.push(0xcf); const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, BigInt(v)); out.push(...new Uint8Array(b.buffer)); }
        } else {
          if (v >= -32) out.push(v & 0xff);
          else if (v >= -128) out.push(0xd0, v & 0xff);
          else if (v >= -32768) { out.push(0xd1); u16(v & 0xffff); }
          else if (v >= -2147483648) { out.push(0xd2); u32(v >>> 0); }
          else { out.push(0xd3); const b = new DataView(new ArrayBuffer(8)); b.setBigInt64(0, BigInt(v)); out.push(...new Uint8Array(b.buffer)); }
        }
      } else {
        const b = new DataView(new ArrayBuffer(8));
        b.setFloat64(0, v);
        out.push(0xcb, ...new Uint8Array(b.buffer));
      }
      return;
    }
    if (typeof v === 'string') {
      const b = text.encode(v);
      if (b.length < 32) out.push(0xa0 | b.length);
      else if (b.length < 0x100) out.push(0xd9, b.length);
      else if (b.length < 0x10000) { out.push(0xda); u16(b.length); }
      else { out.push(0xdb); u32(b.length); }
      for (let i = 0; i < b.length; i++) out.push(b[i]);
      return;
    }
    if (v instanceof Uint8Array) {
      if (v.length < 0x100) out.push(0xc4, v.length);
      else if (v.length < 0x10000) { out.push(0xc5); u16(v.length); }
      else { out.push(0xc6); u32(v.length); }
      for (let i = 0; i < v.length; i++) out.push(v[i]);
      return;
    }
    if (v instanceof ExtHandle) {
      const n = v.data.length;
      if (n === 1) out.push(0xd4);
      else if (n === 2) out.push(0xd5);
      else if (n === 4) out.push(0xd6);
      else if (n === 8) out.push(0xd7);
      else if (n === 16) out.push(0xd8);
      else if (n < 0x100) out.push(0xc7, n);
      else { out.push(0xc8); u16(n); }
      out.push(v.type & 0xff, ...v.data);
      return;
    }
    if (Array.isArray(v)) {
      if (v.length < 16) out.push(0x90 | v.length);
      else if (v.length < 0x10000) { out.push(0xdc); u16(v.length); }
      else { out.push(0xdd); u32(v.length); }
      v.forEach(write);
      return;
    }
    if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length < 16) out.push(0x80 | entries.length);
      else if (entries.length < 0x10000) { out.push(0xde); u16(entries.length); }
      else { out.push(0xdf); u32(entries.length); }
      for (const [k, val] of entries) { write(k); write(val); }
      return;
    }
    throw new Error(`msgpack: cannot encode ${typeof v}`);
  };
  write(value);
  return Uint8Array.from(out);
}
