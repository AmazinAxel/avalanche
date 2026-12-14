// Daily slip: today's + recently overdue dated entries from every plan → 1-bit printer rows.
//
// Layout (paper is the budget: every line cropped to its own ink):
//        Sunday, December 13th        date centered
//   Due now! ───────────────────      overdue (1..MAX_LATE days) first: label + 2-dot rule
//   Morning ────────────────────      timed slot: label + 2-dot rule to the edge
//   ◆ task                  2d ago    every task gets a diamond (overdue: right tag)
//   Afternoon ──────────────────
//   ◆ task
//   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━      all-day: bare 4-dot rule, always last
//   ◆ task
// Only one today-group present → treated as all-day (bare thick rule, no label).
// Overdue (1..MAX_LATE days) → "Due now!" group first, oldest first, tag "Nd ago"; older → never printed
// (a forgotten task stops spamming paper; a slip of only stale tasks doesn't print).
// Slots = fixed hours the due dialog stores (09:00 / 13:00 / 18:00); any other
// time is classed by hour so legacy entries still land somewhere sensible.

import type { Data } from "../plan-store";
import { DIAMOND, DIAMOND_W, ROW_BYTES, WIDTH, line, textWidth } from "./font";

export type Task = { text: string; slot: Slot; late: number; due: string };
type Slot = 0 | 1 | 2 | 3; // all-day, morning, afternoon, evening
const HEADER = ["", "Morning", "Afternoon", "Evening"];
const ORDER: Slot[] = [1, 2, 3, 0]; // all-day last (overdue group goes first, separately)
const MAX_LATE = 2;   // 3+ days overdue → dropped

// Gaps are ink to ink (lines carry no padding of their own).
const GAP_LINE = 3;   // wrapped lines of one task
const GAP_TASK = 6;   // between tasks
const GAP_RULE = 8;   // around a rule
const GAP_GROUP = 12; // last task → next rule
const INDENT = DIAMOND_W + 6;
const TAG_GAP = 12;   // min px between text and a right-aligned tag / label and its rule
const THIN = 2, THICK = 4;
const DUE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dayNum = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86_400_000;

const slotOf = (hh: string | undefined): Slot => {
  if (hh === undefined) return 0;
  const h = +hh;
  return h < 12 ? 1 : h < 17 ? 2 : 3;
};

// No dedupe (by request): same text in two lists prints twice.
export function tasksFor(data: Data, now: Date): Task[] {
  const today = ymd(now);
  const out: Task[] = [];
  for (const plan of data.plans) for (const list of plan.lists) for (const e of list.entries) {
    const m = e.due && DUE_RE.exec(e.due);
    if (!m || !e.text.trim()) continue;
    const day = `${m[1]}-${m[2]}-${m[3]}`;
    const late = dayNum(today) - dayNum(day);
    if (late < 0 || late > MAX_LATE) continue;
    out.push({ text: e.text.replace(/\s+/g, " ").trim(), slot: slotOf(m[4]), late, due: e.due! });
  }
  // Stable: oldest due first, then board order (slot grouping happens in layout).
  return out.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
}

// Greedy word wrap to `width` px; words longer than a line are split by character.
export function wrap(text: string, width: number, firstWidth = width): string[] {
  const lines: string[] = [];
  let cur = "";
  const limit = () => (lines.length ? width : firstWidth);
  for (const word of text.split(" ")) {
    const next = cur ? `${cur} ${word}` : word;
    if (textWidth(next) <= limit()) { cur = next; continue; }
    if (cur) { lines.push(cur); cur = ""; }
    let w = word;
    while (textWidth(w) > limit()) {
      let n = w.length;
      while (n > 1 && textWidth(w.slice(0, n)) > limit()) n--;
      lines.push(w.slice(0, n));
      w = w.slice(n);
    }
    cur = w;
  }
  if (cur) lines.push(cur);
  return lines;
}

export type Item =
  | { kind: "rule"; label?: string; thick: boolean }
  | { kind: "task"; text: string; tag?: string };
export type Slip = { date: string; items: Item[] };

const ordinal = (n: number) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th");

// Pure layout: what goes on the slip, in order. null = nothing due.
export function layout(tasks: Task[], now: Date): Slip | null {
  if (!tasks.length) return null;
  const date = `${now.toLocaleDateString("en-US", { weekday: "long" })}, ${now.toLocaleDateString("en-US", { month: "long" })} ${ordinal(now.getDate())}`;
  const late = tasks.filter((t) => t.late > 0);
  const today = tasks.filter((t) => t.late === 0);
  const groups = ORDER.map((s) => today.filter((t) => t.slot === s)).filter((g) => g.length);
  const items: Item[] = [];
  if (late.length) {
    items.push({ kind: "rule", label: "Due now!", thick: false });
    for (const t of late) items.push({ kind: "task", text: t.text, tag: `${t.late}d ago` });
  }
  for (const g of groups) {
    const slot = groups.length > 1 ? g[0]!.slot : 0; // lone slot group reads as all-day
    items.push(slot ? { kind: "rule", label: HEADER[slot]!, thick: false } : { kind: "rule", thick: true });
    for (const t of g) items.push({ kind: "task", text: t.text });
  }
  return { date, items };
}

const blank = (n: number) => Array.from({ length: n }, () => new Uint8Array(ROW_BYTES));
const fill = (row: Uint8Array, from: number) => { for (let px = from; px < WIDTH; px++) row[px >> 3]! |= 1 << (px & 7); };

// Rule: optional label, then a bar to the right edge vertically centered on the label's caps.
function ruleRows(label: string | undefined, thick: boolean): Uint8Array[] {
  const h = thick ? THICK : THIN;
  if (!label) { const rows = blank(h); rows.forEach((r) => fill(r, 0)); return rows; }
  const rows = line([[label, 0]]);
  const top = (line([["M", 0]]).length - h) >> 1;
  for (let i = 0; i < h; i++) fill(rows[top + i]!, textWidth(label) + TAG_GAP);
  return rows;
}

function taskRows(text: string, tag: string | undefined): Uint8Array[] {
  const body = WIDTH - INDENT;
  const first = tag ? body - textWidth(tag) - TAG_GAP : body;
  const rows: Uint8Array[] = [];
  wrap(text, body, first).forEach((t, i) => {
    if (i) rows.push(...blank(GAP_LINE));
    rows.push(...line([
      [t, INDENT],
      ...(i === 0 ? [[DIAMOND, 0] as [string, number]] : []),
      ...(i === 0 && tag ? [[tag, WIDTH - textWidth(tag)] as [string, number]] : []),
    ]));
  });
  return rows;
}

// Empty array = nothing due → caller skips the printer entirely.
export function slipRows(tasks: Task[], now: Date): Uint8Array[] {
  const slip = layout(tasks, now);
  if (!slip) return [];
  const rows = line([[slip.date, Math.max(0, (WIDTH - textWidth(slip.date)) >> 1)]]);
  let prev: Item["kind"] = "rule"; // date behaves like a rule for spacing
  for (const it of slip.items) {
    if (it.kind === "rule") {
      rows.push(...blank(prev === "task" ? GAP_GROUP : GAP_RULE), ...ruleRows(it.label, it.thick));
    } else {
      rows.push(...blank(prev === "rule" ? GAP_RULE : GAP_TASK), ...taskRows(it.text, it.tag));
    }
    prev = it.kind;
  }
  return rows;
}
