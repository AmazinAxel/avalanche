// Probe a cat printer: dump replies to state/info queries, optionally print.
// bun src/print/probe.ts <addr> [--print [--text s] [--q 0x31..0x35] [--energy 0xNNNN]] [--ladder e1,e2,..]
// --ladder: one labelled line per energy level (calibration strip).

import { CMD, Printer } from "./cat";
import { renderLine } from "./font";

const addr = process.argv[2];
if (!addr) throw new Error("usage: probe.ts <addr> [--print ...] [--ladder ...]");
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join(" ");

const p = await Printer.open(addr);
p.onReply = (r) => console.log(`reply cmd=${r.cmd < 0 ? "raw" : "0x" + r.cmd.toString(16)} data=[${hex(r.data)}]`);

await p.send(CMD.info);
const st = await p.ask(CMD.state);
console.log(`state=[${hex(st.data)}] paper=${!(st.data[0]! & 1)} battery?=${st.data[2]}`);

const quality = Number(arg("--q") ?? 0x35);
if (process.argv.includes("--print")) {
  await p.print(renderLine(arg("--text") ?? "Sun Dec 13  AM call bob"), { quality, energy: Number(arg("--energy") ?? 0xffff) });
}
const ladder = arg("--ladder");
if (ladder) {
  for (const e of ladder.split(",").map(Number)) {
    await p.print(renderLine(`${e.toString(16).toUpperCase()}  Morning call bob`), { quality, energy: e, feed: 0 });
  }
}
await p.close();
