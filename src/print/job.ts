// Daily slip job (systemd timer, 11:00): today's + overdue tasks → thermal printer.
// Separate process from the server: reads plan.db read-only (WAL = safe alongside the writer),
// so a Bluetooth failure can never take down the server. Nothing due → exits without touching the radio.
//   PLAN_DATA_DIR  data dir holding plan.db (default ./data)
//   PLAN_PRINTER   printer MAC, e.g. D1:06:24:29:0C:85
//   --dry          print slip as ASCII art to stdout, no Bluetooth
//   --items        print the slip layout as text, no Bluetooth

import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import type { Data } from "../plan-store";
import { Printer } from "./cat";
import { WIDTH } from "./font";
import { layout, slipRows, tasksFor } from "./slip";

const db = new Database(resolve(process.env.PLAN_DATA_DIR || "data", "plan.db"), { readonly: true });
const row = db.query<{ json: string }, []>("SELECT json FROM data WHERE id = 1").get();
db.close();
if (!row) { console.log("no data"); process.exit(0); }

const now = new Date();
const tasks = tasksFor(JSON.parse(row.json) as Data, now);
if (process.argv.includes("--items")) {
  const slip = layout(tasks, now);
  console.log(slip ? `date   ${slip.date}` : "nothing due");
  for (const it of slip?.items ?? []) console.log(it.kind === "rule" ? `rule   ${it.label ?? ""}${it.thick ? " (thick)" : ""}` : `task   ${it.text}${it.tag ? `  [${it.tag}]` : ""}`);
  process.exit(0);
}
const rows = slipRows(tasks, now);
if (!rows.length) { console.log("nothing due"); process.exit(0); }

if (process.argv.includes("--dry")) {
  for (const r of rows) console.log(Array.from({ length: WIDTH }, (_, x) => (r[x >> 3]! >> (x & 7)) & 1 ? "#" : " ").join("").trimEnd());
  process.exit(0);
}

const addr = process.env.PLAN_PRINTER;
if (!addr) throw new Error("PLAN_PRINTER not set");
const p = await Printer.open(addr);
try {
  await p.print(rows);
  console.log(`printed ${rows.length} rows (${(rows.length / 8).toFixed(1)} mm)`);
} finally {
  await p.close(true); // drop the link: printer may sleep, radio idles
}
