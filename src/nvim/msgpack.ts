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

class Incomplete extends Error {}

export class Decoder {
  private buf = new Uint8Array(0);
  private view = new DataView(this.buf.buffer);
  private pos = 0;
  private readonly text = new TextDecoder();

  feed(chunk: Uint8Array): void {
    const rest = this.buf.subarray(this.pos);
    const merged = new Uint8Array(rest.length + chunk.length);
    merged.set(rest, 0);
    merged.set(chunk, rest.length);
    this.buf = merged;
    this.view = new DataView(merged.buffer);
    this.pos = 0;
  }

  /** Next complete value, or undefined if more bytes are needed. */
  next(): unknown | undefined {
    if (this.pos >= this.buf.length) return undefined;
    const start = this.pos;
    try {
      return this.read();
    } catch (e) {
      if (e instanceof Incomplete) {
        this.pos = start;
        return undefined;
      }
      throw e;
    }
  }

  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new Incomplete();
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
