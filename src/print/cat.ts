// Cat-protocol thermal printer (PD01 / GB / MX family) through BlueZ over D-Bus.
// Frame: 51 78 <cmd> 00 <len lo> <len hi> <data..> <crc8(data)> ff
// Commands go to ae01 (write-without-response); replies arrive on ae02 (notify),
// same framing with byte 3 = 01.

import { Bus, type Signal } from "./dbus";

const BLUEZ = "org.bluez";
const PROPS = "org.freedesktop.DBus.Properties";
const CHAR = "org.bluez.GattCharacteristic1";
const uuid = (short: string) => `0000${short}-0000-1000-8000-00805f9b34fb`;

export const CMD = {
  retract: 0xa0, paper: 0xa1, feed: 0xbd, bitmap: 0xa2, state: 0xa3, quality: 0xa4,
  lattice: 0xa6, info: 0xa8, flow: 0xae, energy: 0xaf, drawMode: 0xbe,
} as const;

const CRC = new Uint8Array(256).map((_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  return c;
});
const crc8 = (d: Uint8Array) => d.reduce((c, b) => CRC[c ^ b]!, 0);

export function frame(cmd: number, data: Uint8Array | number[] = [0]): Uint8Array {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  return new Uint8Array([0x51, 0x78, cmd, 0x00, d.length & 0xff, d.length >> 8, ...d, crc8(d), 0xff]);
}

const LATTICE_START = [0xaa, 0x55, 0x17, 0x38, 0x44, 0x5f, 0x5f, 0x5f, 0x44, 0x38, 0x2c];
const LATTICE_END = [0xaa, 0x55, 0x17, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x17];

export type Reply = { cmd: number; data: Uint8Array; raw: Uint8Array };

function unframe(raw: Uint8Array): Reply | null {
  if (raw.length < 8 || raw[0] !== 0x51 || raw[1] !== 0x78) return null;
  const len = raw[4]! | (raw[5]! << 8);
  return { cmd: raw[2]!, data: raw.slice(6, 6 + len), raw };
}

export class Printer {
  onReply: (r: Reply) => void = () => {};
  private waiters: { cmd: number; resolve: (r: Reply) => void; when?: (r: Reply) => boolean }[] = [];
  private done: Promise<Reply> | null = null;
  private resumed: (() => void) | null = null;
  paused = false;

  // chunk = max bytes per write (ATT MTU - 3); several frames ride in one write.
  private constructor(private bus: Bus, readonly dev: string, private tx: string, private rx: string, private chunk: number) {}

  // addr "D1:06:24:29:0C:85". Connects if needed, waits for GATT, subscribes to ae02.
  static async open(addr: string, adapter = "hci0"): Promise<Printer> {
    const bus = await Bus.system();
    // Radio is off between jobs (host powerOnBoot = false); power it for this job. Set returns once powered.
    // Powering off is the host's job (systemd ExecStopPost), so a crash or timeout can't leave it on.
    await bus.call(BLUEZ, `/org/bluez/${adapter}`, PROPS, "Set", "ssv", ["org.bluez.Adapter1", "Powered", ["b", true]]);
    const dev = `/org/bluez/${adapter}/dev_${addr.toUpperCase().replaceAll(":", "_")}`;
    const signals: ((s: Signal) => void)[] = [];
    bus.onSignal = (s) => signals.forEach((f) => f(s));
    await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s",
      [`type='signal',sender='${BLUEZ}',interface='${PROPS}',member='PropertiesChanged',path_namespace='${dev}'`]);

    // Unknown to BlueZ (fresh host, cache expired): filtered LE scan until it appears, then stop.
    // Filter on af30: the only service UUID the PD01 advertises (ae30 is not in its advert).
    // Radio scans only for these seconds; caller bounds total time (systemd TimeoutStartSec).
    const known = await bus.call(BLUEZ, dev, PROPS, "Get", "ss", ["org.bluez.Device1", "Address"]).then(() => true, () => false);
    if (!known) {
      const hci = `/org/bluez/${adapter}`;
      await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s",
        [`type='signal',sender='${BLUEZ}',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'`]);
      const found = new Promise<void>((r) => signals.push((s) => { if (s.member === "InterfacesAdded" && s.body[0] === dev) r(); }));
      await bus.call(BLUEZ, hci, "org.bluez.Adapter1", "SetDiscoveryFilter", "a{sv}",
        [new Map<string, [string, unknown]>([["Transport", ["s", "le"]], ["UUIDs", ["as", [uuid("af30")]]]])]);
      await bus.call(BLUEZ, hci, "org.bluez.Adapter1", "StartDiscovery");
      await found;
      await bus.call(BLUEZ, hci, "org.bluez.Adapter1", "StopDiscovery");
    }

    const [resolved] = await bus.call(BLUEZ, dev, PROPS, "Get", "ss", ["org.bluez.Device1", "ServicesResolved"]) as [[string, boolean]];
    if (!resolved[1]) {
      const ready = new Promise<void>((r) => signals.push((s) => {
        const ch = s.body[1] as Map<string, [string, unknown]>;
        if (s.path === dev && ch.get("ServicesResolved")?.[1] === true) r();
      }));
      await bus.call(BLUEZ, dev, "org.bluez.Device1", "Connect");
      await ready;
    }

    const [objs] = await bus.call(BLUEZ, "/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects") as [Map<string, Map<string, Map<string, [string, unknown]>>>];
    const find = (u: string) => {
      for (const [path, ifaces] of objs) if (path.startsWith(dev) && ifaces.get(CHAR)?.get("UUID")?.[1] === uuid(u)) return path;
      throw new Error(`printer: characteristic ${u} not found`);
    };
    const tx = find("ae01");
    const mtu = (objs.get(tx)!.get(CHAR)!.get("MTU")?.[1] as number | undefined) ?? 23;
    const p = new Printer(bus, dev, tx, find("ae02"), mtu - 3);
    signals.push((s) => {
      if (s.path !== p.rx) return;
      const v = (s.body[1] as Map<string, [string, unknown]>).get("Value");
      if (v) p.handle(v[1] as Uint8Array);
    });
    await bus.call(BLUEZ, p.rx, CHAR, "StartNotify");
    return p;
  }

  private handle(raw: Uint8Array) {
    const r = unframe(raw);
    if (!r) { this.onReply({ cmd: -1, data: raw, raw }); return; }
    if (r.cmd === CMD.flow) {
      this.paused = r.data[0] === 0x10;
      if (!this.paused) { this.resumed?.(); this.resumed = null; }
    }
    this.onReply(r);
    const i = this.waiters.findIndex((w) => w.cmd === r.cmd && (!w.when || w.when(r)));
    if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(r);
  }

  // One GATT write; waits on printer flow control (ae 10 = pause, ae 00 = resume) first.
  // last: arm the completion wait only once the final bytes are past any pause, so a mid-job
  // resume (also ae 00) can never be mistaken for "done".
  private async write(bytes: Uint8Array, last = false) {
    if (this.paused) await new Promise<void>((r) => (this.resumed = r));
    if (last) this.done = this.wait(CMD.flow, (r) => r.data[0] === 0x00);
    await this.bus.call(BLUEZ, this.tx, CHAR, "WriteValue", "aya{sv}", [bytes, new Map([["type", ["s", "command"]]])]);
  }

  // Whole frames packed into as few writes as the MTU allows (never split: a frame lost mid-way stays atomic).
  private async writeFrames(frames: Uint8Array[]) {
    let buf: number[] = [];
    for (const f of frames) {
      if (buf.length + f.length > this.chunk && buf.length) { await this.write(new Uint8Array(buf)); buf = []; }
      buf.push(...f);
    }
    if (buf.length) await this.write(new Uint8Array(buf), true);
  }

  send(cmd: number, data?: Uint8Array | number[]) {
    return this.write(frame(cmd, data));
  }

  // Sends cmd and resolves on the printer's reply with the same cmd byte.
  // Resolves on the next reply with this cmd byte (register before triggering it).
  wait(cmd: number, when?: (r: Reply) => boolean): Promise<Reply> {
    return new Promise<Reply>((resolve) => this.waiters.push({ cmd, resolve, when }));
  }

  ask(cmd: number, data?: Uint8Array | number[]): Promise<Reply> {
    const p = new Promise<Reply>((resolve) => this.waiters.push({ cmd, resolve }));
    return this.send(cmd, data).then(() => p);
  }

  // One print job, PD01 sequence (rhnvrm/catprinter pd01.go, fw 1.0.11). rows = 48-byte bitmap rows.
  // PD01 ignores energy (0x0000 prints as black as 0xFFFF, tested); darkness = quality/speed: 0x35 = slowest = black.
  // Resolves when the printer reports completion (ae 00). Throws on paper out before burning anything.
  async print(rows: Uint8Array[], { energy = 0, quality = 0x35, feed = 1 } = {}) {
    const st = await this.ask(CMD.state);
    if ((st.data[0] ?? 0) & 1) throw new Error("printer: out of paper");
    // Pull back part of the last job's trailing push: less top blank. Must stay well short of the push:
    // the roller sits at the head, a torn edge pulled back to it falls off and jams. 0x06 fed clean;
    // 0x08+ jammed (limit varies per tear). Slip starts on ink; only top feed = backlash push below.
    // Own command + state round-trip: bundled into the job frames, PD01 ignored it (tested).
    await this.send(CMD.retract, [0x06, 0x00]);
    await Bun.sleep(2000); // retract reports nothing when done; job sent right away cancels it (tested)
    await this.ask(CMD.state);
    // Trailing state query → printer answers ae 00 once the job is through.
    await this.writeFrames([
      frame(CMD.paper, [0x04, 0x00]), // take up gear backlash after retract (else first rows print skewed)
      frame(CMD.quality, [quality]),
      frame(CMD.energy, [energy >> 8, energy & 0xff]), // big-endian; ignored by PD01, kept per reference sequence
      frame(CMD.drawMode, [0x01]), // "apply energy"
      frame(CMD.lattice, LATTICE_START),
      ...rows.map((r) => frame(CMD.bitmap, r)),
      frame(CMD.feed, [feed]),
      frame(CMD.paper, [0x2c, 0x00]), // trailing push past the tear bar; 0x24 tears on last ink, 0x28 just short, 0x30 too much
      frame(CMD.lattice, LATTICE_END),
      frame(CMD.state),
    ]);
    await this.done;
    this.done = null;
  }

  async close(disconnect = false) {
    await this.bus.call(BLUEZ, this.rx, CHAR, "StopNotify").catch(() => {});
    if (disconnect) await this.bus.call(BLUEZ, this.dev, "org.bluez.Device1", "Disconnect").catch(() => {});
    this.bus.close();
  }
}
