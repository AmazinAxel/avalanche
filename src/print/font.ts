// Text → 1-bit 384px printer rows (LSB = leftmost pixel). Proportional Sora, pre-rendered by gen-font.ts.

import { BASE, GLYPHS, KERN, LINE_H } from "./sora";

export const WIDTH = 384;
export const ROW_BYTES = WIDTH / 8;

type Glyph = { w: number; rows: number[] };
const cache = new Map<number, Glyph>();
function glyph(cp: number): Glyph {
  let g = cache.get(cp);
  if (g) return g;
  const [w, hex] = GLYPHS[cp] ?? GLYPHS[0x3f]!; // missing → "?"
  g = { w, rows: hex ? hex.split(",").map((h) => parseInt(h, 16)) : [] };
  cache.set(cp, g);
  return g;
}

// Inked row span of a glyph (top inclusive, bottom exclusive); empty → null.
const span = (g: Glyph): [number, number] | null => {
  const t = g.rows.findIndex(Boolean);
  return t < 0 ? null : [t, g.rows.length];
};

// Pen advance from `prev` to the next glyph (BASE cancels label padding; KERN = pair kerning + rounding).
const step = (prev: string, ch: string) => glyph(prev.codePointAt(0)!).w + BASE + (KERN[prev + ch] ?? 0);

export const textWidth = (text: string) => {
  const cs = [...text];
  return cs.reduce((w, ch, i) => w + (i ? step(cs[i - 1]!, ch) : 0), 0) + (cs.length ? glyph(cs.at(-1)!.codePointAt(0)!).w + BASE : 0);
};

// Draw `text` with its pen starting at x into a full-height canvas; returns its ink span.
function draw(canvas: Uint8Array[], text: string, x: number): [number, number] | null {
  const cs = [...text];
  let ink: [number, number] | null = null;
  for (let i = 0; i < cs.length; i++) {
    if (i) x += step(cs[i - 1]!, cs[i]!);
    const g = glyph(cs[i]!.codePointAt(0)!);
    if (x + g.w + BASE > WIDTH) break;
    const s = span(g);
    if (s) ink = ink ? [Math.min(ink[0], s[0]), Math.max(ink[1], s[1])] : s;
    g.rows.forEach((bits, y) => {
      if (!bits) return;
      const row = canvas[y]!;
      for (let b = 0; b < g.w; b++) {
        if (!(bits & (1 << (g.w - 1 - b)))) continue;
        const px = x + b;
        if (px >= 0 && px < WIDTH) row[px >> 3]! |= 1 << (px & 7);
      }
    });
  }
  return ink;
}

// Task marker: filled square rotated 45°, drawn (not a font glyph), centered on the x-height.
export const DIAMOND = "◆";
const R = 4; // half-diagonal → 9 px across
export const DIAMOND_W = 2 * R + 1;
function diamond(canvas: Uint8Array[], x: number): [number, number] {
  const [t, b] = span(glyph(0x78))!; // "x"
  const cy = (t + b - 1) >> 1;
  for (let dy = -R; dy <= R; dy++) {
    const row = canvas[cy + dy]!;
    for (let px = x + Math.abs(dy); px <= x + 2 * R - Math.abs(dy); px++) row[px >> 3]! |= 1 << (px & 7);
  }
  return [cy - R, cy + R + 1];
}

// Printed block + how far its ink pokes past the cap-height..baseline box (above: ascenders/accents
// taller than caps, below: descenders). Spacing is measured box to box so lines look evenly spaced
// whatever letters they hold.
export type Block = Uint8Array[] & { over?: number; under?: number };

const CAP = span(glyph(0x48))!; // "H": [cap top, baseline)

// One printed line from text pieces at x offsets (shared baseline), cropped to the ink actually
// present (no reserved ascender/descender rows); over/under = ink beyond the cap box. Pieces past
// WIDTH are cut; caller wraps with textWidth.
export function line(parts: [text: string, x: number][]): Block {
  const canvas = Array.from({ length: LINE_H }, () => new Uint8Array(ROW_BYTES));
  let top = LINE_H, bottom = 0;
  for (const [text, x] of parts) {
    const s = text === DIAMOND ? diamond(canvas, x) : draw(canvas, text, x);
    if (s) { top = Math.min(top, s[0]); bottom = Math.max(bottom, s[1]); }
  }
  if (top >= bottom) return [];
  top = Math.min(top, CAP[0]); bottom = Math.max(bottom, CAP[1]); // box always spans the caps
  const b: Block = canvas.slice(top, bottom);
  b.over = CAP[0] - top; b.under = bottom - CAP[1];
  return b;
}

export const renderLine = (text: string, x = 0) => line([[text, x]]);
