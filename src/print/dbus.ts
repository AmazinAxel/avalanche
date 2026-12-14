// Minimal D-Bus client over the system bus unix socket (Bun built-ins only).
// Enough for BlueZ: method calls, replies, errors, signals. Little-endian only.
// Values: basic types as JS values, `ay` as Uint8Array, arrays as JS arrays,
// dicts `a{..}` as Map, structs as arrays, variants as [signature, value].

export type Variant = [string, unknown];
type Msg = { type: number; serial: number; fields: Map<number, unknown>; body: unknown[] };
type Pending = { resolve: (v: unknown[]) => void; reject: (e: Error) => void };

const ALIGN: Record<string, number> = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, "(": 8, "{": 8, v: 1, h: 4 };
const enc = new TextEncoder();
const dec = new TextDecoder();

// End index (exclusive) of the single complete type starting at sig[i].
function typeEnd(sig: string, i: number): number {
  const c = sig[i];
  if (c === "a") return typeEnd(sig, i + 1);
  if (c === "(" || c === "{") {
    const close = c === "(" ? ")" : "}";
    let j = i + 1;
    while (sig[j] !== close) j = typeEnd(sig, j);
    return j + 1;
  }
  return i + 1;
}

export function splitSig(sig: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < sig.length; ) { const e = typeEnd(sig, i); out.push(sig.slice(i, e)); i = e; }
  return out;
}

class Writer {
  b: number[] = [];
  pad(n: number) { while (this.b.length % n) this.b.push(0); }
  u8(v: number) { this.b.push(v & 0xff); }
  u16(v: number) { this.pad(2); this.b.push(v & 0xff, (v >> 8) & 0xff); }
  u32(v: number) { this.pad(4); this.b.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff); }
  u64(v: bigint) { this.pad(8); for (let k = 0n; k < 64n; k += 8n) this.b.push(Number((v >> k) & 0xffn)); }
  str(s: string) { const e = enc.encode(s); this.u32(e.length); this.b.push(...e, 0); }
  sig(s: string) { const e = enc.encode(s); this.u8(e.length); this.b.push(...e, 0); }

  value(t: string, v: unknown): void {
    switch (t[0]) {
      case "y": return this.u8(v as number);
      case "b": return this.u32(v ? 1 : 0);
      case "n": case "q": return this.u16(v as number);
      case "i": case "u": case "h": return this.u32(v as number);
      case "x": case "t": return this.u64(BigInt(v as number | bigint));
      case "s": case "o": return this.str(v as string);
      case "g": return this.sig(v as string);
      case "v": { const [s, x] = v as Variant; this.sig(s); return this.value(s, x); }
      case "(": case "{": {
        this.pad(8);
        const parts = splitSig(t.slice(1, -1));
        const vals = v as unknown[];
        parts.forEach((p, k) => this.value(p, vals[k]));
        return;
      }
      case "a": {
        const el = t.slice(1);
        this.u32(0);
        const lenAt = this.b.length - 4;
        this.pad(ALIGN[el[0]!]!);
        const start = this.b.length;
        const items: unknown[] = el[0] === "{"
          ? [...(v instanceof Map ? v : new Map(Object.entries(v as object)))]
          : el === "y" ? [...(v as Uint8Array)] : (v as unknown[]);
        for (const it of items) this.value(el, it);
        const len = this.b.length - start;
        this.b[lenAt] = len & 0xff; this.b[lenAt + 1] = (len >> 8) & 0xff;
        this.b[lenAt + 2] = (len >> 16) & 0xff; this.b[lenAt + 3] = (len >>> 24) & 0xff;
        return;
      }
    }
    throw new Error(`dbus: unsupported type ${t}`);
  }
}

class Reader {
  constructor(public d: DataView, public o = 0) {}
  pad(n: number) { this.o = Math.ceil(this.o / n) * n; }
  u8() { return this.d.getUint8(this.o++); }
  u16() { this.pad(2); const v = this.d.getUint16(this.o, true); this.o += 2; return v; }
  u32() { this.pad(4); const v = this.d.getUint32(this.o, true); this.o += 4; return v; }
  str(len: number) { const s = dec.decode(new Uint8Array(this.d.buffer, this.d.byteOffset + this.o, len)); this.o += len + 1; return s; }

  value(t: string): unknown {
    switch (t[0]) {
      case "y": return this.u8();
      case "b": return this.u32() !== 0;
      case "n": { const v = this.u16(); return v > 0x7fff ? v - 0x10000 : v; }
      case "q": return this.u16();
      case "i": return this.u32() | 0;
      case "u": case "h": return this.u32();
      case "x": case "t": { this.pad(8); const v = this.d.getBigUint64(this.o, true); this.o += 8; return t[0] === "x" ? BigInt.asIntN(64, v) : v; }
      case "d": { this.pad(8); const v = this.d.getFloat64(this.o, true); this.o += 8; return v; }
      case "s": case "o": return this.str(this.u32());
      case "g": return this.str(this.u8());
      case "v": { const s = this.value("g") as string; return [s, this.value(s)] as Variant; }
      case "(": case "{": { this.pad(8); return splitSig(t.slice(1, -1)).map((p) => this.value(p)); }
      case "a": {
        const el = t.slice(1);
        const len = this.u32();
        this.pad(ALIGN[el[0]!]!);
        const end = this.o + len;
        if (el === "y") { const a = new Uint8Array(this.d.buffer.slice(this.d.byteOffset + this.o, this.d.byteOffset + end)); this.o = end; return a; }
        const out: unknown[] = [];
        while (this.o < end) out.push(this.value(el));
        return el[0] === "{" ? new Map(out as [unknown, unknown][]) : out;
      }
    }
    throw new Error(`dbus: unsupported type ${t}`);
  }
}

// Header field codes
const PATH = 1, IFACE = 2, MEMBER = 3, ERROR = 4, REPLY = 5, DEST = 6, SIG = 8;

export type Signal = { path: string; iface: string; member: string; body: unknown[] };

export class Bus {
  private serial = 0;
  private buf = new Uint8Array(0);
  private pending = new Map<number, Pending>();
  private authed = false;
  private onAuth?: (ok: boolean) => void;
  onSignal: (s: Signal) => void = () => {};
  private sock!: Awaited<ReturnType<typeof Bun.connect>>;

  static async system(): Promise<Bus> {
    const bus = new Bus();
    const authed = new Promise<boolean>((r) => (bus.onAuth = r));
    bus.sock = await Bun.connect({
      unix: process.env.DBUS_SYSTEM_BUS_ADDRESS?.replace(/^unix:path=/, "") ?? "/run/dbus/system_bus_socket",
      socket: {
        data: (_s, chunk) => bus.feed(chunk),
        close: () => { for (const p of bus.pending.values()) p.reject(new Error("dbus: closed")); bus.pending.clear(); },
      },
    });
    const uid = enc.encode(String(process.getuid!()));
    bus.sock.write(`\0AUTH EXTERNAL ${[...uid].map((c) => c.toString(16).padStart(2, "0")).join("")}\r\n`);
    if (!(await authed)) throw new Error("dbus: auth rejected");
    bus.sock.write("BEGIN\r\n");
    await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello");
    return bus;
  }

  close() { this.sock.end(); }

  call(dest: string, path: string, iface: string, member: string, sig = "", args: unknown[] = []): Promise<unknown[]> {
    const serial = ++this.serial;
    const fields: [number, Variant][] = [[PATH, ["o", path]], [IFACE, ["s", iface]], [MEMBER, ["s", member]], [DEST, ["s", dest]]];
    if (sig) fields.push([SIG, ["g", sig]]);
    const body = new Writer();
    splitSig(sig).forEach((t, k) => body.value(t, args[k]));
    const h = new Writer();
    h.u8(0x6c); h.u8(1); h.u8(0); h.u8(1);
    h.u32(body.b.length); h.u32(serial);
    h.value("a(yv)", fields);
    h.pad(8);
    this.sock.write(new Uint8Array([...h.b, ...body.b]));
    return new Promise((resolve, reject) => this.pending.set(serial, { resolve, reject }));
  }

  private feed(chunk: Uint8Array) {
    if (!this.authed) {
      const line = dec.decode(chunk);
      this.authed = line.startsWith("OK");
      this.onAuth?.(this.authed);
      return;
    }
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf); merged.set(chunk, this.buf.length);
    this.buf = merged;
    while (this.buf.length >= 16) {
      const dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.length);
      const bodyLen = dv.getUint32(4, true);
      const fieldsLen = dv.getUint32(12, true);
      const bodyAt = Math.ceil((16 + fieldsLen) / 8) * 8;
      const total = bodyAt + bodyLen;
      if (this.buf.length < total) return;
      const msgBuf = this.buf.slice(0, total);
      this.buf = this.buf.slice(total);
      this.dispatch(this.parse(msgBuf, bodyAt));
    }
  }

  private parse(b: Uint8Array, bodyAt: number): Msg {
    const dv = new DataView(b.buffer, b.byteOffset, b.length);
    const r = new Reader(dv, 12);
    const raw = r.value("a(yv)") as [number, Variant][];
    const fields = new Map<number, unknown>(raw.map(([k, [, v]]) => [k, v]));
    const sig = (fields.get(SIG) as string) ?? "";
    // Body alignment is relative to message start; bodyAt is 8-aligned so same thing.
    const br = new Reader(new DataView(b.buffer, b.byteOffset + bodyAt, b.length - bodyAt));
    return { type: b[1]!, serial: dv.getUint32(8, true), fields, body: splitSig(sig).map((t) => br.value(t)) };
  }

  private dispatch(m: Msg) {
    if (m.type === 2 || m.type === 3) {
      const p = this.pending.get(m.fields.get(REPLY) as number);
      if (!p) return;
      this.pending.delete(m.fields.get(REPLY) as number);
      if (m.type === 2) p.resolve(m.body);
      else p.reject(new Error(`${m.fields.get(ERROR)}: ${m.body[0] ?? ""}`));
    } else if (m.type === 4) {
      this.onSignal({ path: m.fields.get(PATH) as string, iface: m.fields.get(IFACE) as string, member: m.fields.get(MEMBER) as string, body: m.body });
    }
  }
}

