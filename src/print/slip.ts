// Daily slip: today's + overdue dated entries from every plan → 1-bit printer rows.
//
// Layout (paper is the budget: no blank lines, no rules, every line cropped to its own ink):
//   • all-day task              Sun Dec 13   date right on the first line (own line only if it can't fit)
//   Morning                                  slot header, only when ≥2 tasks share it
//   • task                              3d   overdue → right tag
//   • lone afternoon task            PM 1d   slot holding 1 task → right tag instead of header
// If every task sits in one slot (or none), no headers/tags at all.
// Slots = fixed hours the due dialog stores (09:00 / 13:00 / 18:00); any other
// time is classed by hour so legacy entries still land somewhere sensible.

import type { Data } from "../plan-store";
import { ROW_BYTES, WIDTH, line, textWidth } from "./font";

export type Task = { text: string; slot: Slot; late: number; due: string };
type Slot = 0 | 1 | 2 | 3; // all-day, morning, afternoon, evening
const HEADER = ["", "Morning", "Afternoon", "Evening"];
const TAG = ["", "AM", "PM", "Eve"];

// Gaps are ink to ink (lines carry no padding of their own).
const GAP_LINE = 3;   // wrapped lines of one task
const GAP_TASK = 5;   // between tasks
const GAP_GROUP = 9;  // before a slot header, after a date-only line
const INDENT = textWidth("•  ");
const TAG_GAP = 12;   // min px between text and a right-aligned tag/date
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
    if (day > today) continue;
    out.push({ text: e.text.replace(/\s+/g, " ").trim(), slot: slotOf(m[4]), late: dayNum(today) - dayNum(day), due: e.due! });
  }
  // Stable: slot, then oldest due first, then board order.
  return out.sort((a, b) => a.slot - b.slot || (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
}

// Greedy word wrap to `width` px; words longer than a line are split by character.
function wrap(text: string, width: number, firstWidth = width): string[] {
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

export type Item = { kind: "header" | "task"; text: string; tag?: string };
export type Slip = { date: string; items: Item[] };

// Pure layout: what goes on the slip, in order. null = nothing due.
export function layout(tasks: Task[], now: Date): Slip | null {
  if (!tasks.length) return null;
  const date = now.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }).replace(",", "");
  const items: Item[] = [];
  const groups = ([0, 1, 2, 3] as Slot[]).map((s) => tasks.filter((t) => t.slot === s)).filter((g) => g.length);
  const labelled = groups.length > 1; // one slot only → the slip says nothing about time
  for (const g of groups) {
    const slot = g[0]!.slot;
    const header = labelled && slot !== 0 && g.length > 1;
    if (header) items.push({ kind: "header", text: HEADER[slot]! });
    for (const t of g) {
      const slotTag = labelled && slot !== 0 && !header ? TAG[slot]! : "";
      const tag = [slotTag, t.late > 0 ? `${t.late}d` : ""].filter(Boolean).join(" ");
      items.push({ kind: "task", text: t.text, ...(tag && { tag }) });
    }
  }
  return { date, items };
}

const blank = (n: number) => Array.from({ length: n }, () => new Uint8Array(ROW_BYTES));
const right = (s: string): [string, number] => [s, WIDTH - textWidth(s)];

// Item → printed lines (each a row block). `corner` = text right-aligned on the first line (tag or date).
function itemLines(it: Item, corner: string): Uint8Array[][] {
  const x = it.kind === "task" ? INDENT : 0;
  const body = WIDTH - x;
  const first = corner ? body - textWidth(corner) - TAG_GAP : body;
  return wrap(it.text, body, first).map((text, i) => line([
    [text, x],
    ...(i === 0 && it.kind === "task" ? [["•", 0] as [string, number]] : []),
    ...(i === 0 && corner ? [right(corner)] : []),
  ]));
}

// Empty array = nothing due → caller skips the printer entirely.
export function slipRows(tasks: Task[], now: Date): Uint8Array[] {
  const slip = layout(tasks, now);
  if (!slip) return [];
  const [head, ...rest] = slip.items;
  // Date shares the first line when that line has no tag of its own and the first word still fits beside it.
  const firstWord = head!.text.split(" ")[0]!;
  const shares = !head!.tag && textWidth(firstWord) <= WIDTH - (head!.kind === "task" ? INDENT : 0) - textWidth(slip.date) - TAG_GAP;

  const rows: Uint8Array[] = [];
  if (!shares) rows.push(...line([right(slip.date)]), ...blank(GAP_GROUP));
  let prev: Item | null = null;
  for (const it of [head!, ...rest]) {
    if (prev) rows.push(...blank(it.kind === "header" ? GAP_GROUP : GAP_TASK));
    itemLines(it, prev === null && shares ? slip.date : it.tag ?? "").forEach((l, i) => {
      if (i) rows.push(...blank(GAP_LINE));
      rows.push(...l);
    });
    prev = it;
  }
  return rows;
}
