import type { Point, Rect } from "../geometry/coords";

/**
 * Native PDF annotations (Update002). Unlike Excalidraw markup, these live inside the PDF file itself as
 * real annotation objects (/Highlight, /Underline, /StrikeOut, /Text, /Ink, /FreeText), so Preview,
 * PDF Expert, Acrobat and every other viewer show them.
 *
 * The model is plain data in DISPLAYED page points (top-left origin, rotation applied), the same space as
 * the Excalidraw scene. pdfAnnotations.ts converts to and from PDF user space.
 */

export type AnnotKind = "highlight" | "underline" | "strikeout" | "note" | "ink" | "freetext";
export type TextMarkupKind = "highlight" | "underline" | "strikeout";

export interface RGB {
  r: number;
  g: number;
  b: number;
}

/** A quadrilateral around one run of text: upper-left, upper-right, lower-left, lower-right (PDF order). */
export type Quad = readonly [Point, Point, Point, Point];

export interface Annot {
  /** Stable id for this session: `r<obj>_<gen>` for annotations read from the PDF, `n<seq>` for new ones. */
  id: string;
  page: number;
  kind: AnnotKind;
  color: RGB;
  /** 0..1 (/CA). */
  opacity: number;
  /** Bounds in displayed points. */
  rect: Rect;
  /** Text markup only. */
  quads?: readonly Quad[];
  /** Ink only: one polyline per stroke. */
  paths?: readonly (readonly Point[])[];
  /** Ink only: stroke width in points. */
  strokeWidth?: number;
  /** Note comment, free-text body, or the comment attached to a markup. */
  contents: string;
  /** Free text only: font size in points. */
  fontSize?: number;
}

export const isTextMarkup = (k: string): k is TextMarkupKind =>
  k === "highlight" || k === "underline" || k === "strikeout";

/** The six swatches the tool strip offers (PDF Expert-like). */
export const PALETTE: readonly { name: string; color: RGB }[] = [
  { name: "Yellow", color: { r: 1, g: 0.85, b: 0.1 } },
  { name: "Green", color: { r: 0.3, g: 0.85, b: 0.35 } },
  { name: "Blue", color: { r: 0.25, g: 0.6, b: 1 } },
  { name: "Pink", color: { r: 1, g: 0.4, b: 0.7 } },
  { name: "Red", color: { r: 0.9, g: 0.15, b: 0.15 } },
  { name: "Black", color: { r: 0, g: 0, b: 0 } },
];

export const INK_WIDTHS = [1, 2, 4] as const;
export const FREETEXT_SIZES = [10, 14, 20] as const;
export const NOTE_SIZE = 20;
export const FREETEXT_PADDING = 2;
export const FREETEXT_LINE_HEIGHT = 1.2;

export function cssColor(c: RGB, alpha = 1): string {
  const ch = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return alpha >= 1 ? `rgb(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)})` : `rgba(${ch(c.r)}, ${ch(c.g)}, ${ch(c.b)}, ${alpha})`;
}

export function sameColor(a: RGB, b: RGB): boolean {
  return Math.abs(a.r - b.r) < 0.01 && Math.abs(a.g - b.g) < 0.01 && Math.abs(a.b - b.b) < 0.01;
}

// ---- geometry -------------------------------------------------------------------------------------

export function quadFromRect(r: Rect): Quad {
  return [
    { x: r.x, y: r.y },
    { x: r.x + r.width, y: r.y },
    { x: r.x, y: r.y + r.height },
    { x: r.x + r.width, y: r.y + r.height },
  ];
}

export function boundsOfPoints(points: readonly Point[], pad = 0): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX - pad, y: minY - pad, width: maxX - minX + 2 * pad, height: maxY - minY + 2 * pad };
}

export function boundsOfQuads(quads: readonly Quad[]): Rect {
  return boundsOfPoints(quads.flat());
}

/**
 * Merges the client rects of a text selection into one rect per line: rects that overlap vertically by
 * more than half the smaller height are the same line. Input and output in displayed page points.
 */
export function mergeLineRects(rects: readonly Rect[]): Rect[] {
  const usable = rects.filter((r) => r.width > 0.5 && r.height > 0.5).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Rect[] = [];
  for (const r of usable) {
    const line = lines.find((l) => {
      const overlap = Math.min(l.y + l.height, r.y + r.height) - Math.max(l.y, r.y);
      return overlap > Math.min(l.height, r.height) / 2;
    });
    if (!line) {
      lines.push({ ...r });
      continue;
    }
    const x1 = Math.min(line.x, r.x);
    const y1 = Math.min(line.y, r.y);
    const x2 = Math.max(line.x + line.width, r.x + r.width);
    const y2 = Math.max(line.y + line.height, r.y + r.height);
    Object.assign(line, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  }
  return lines;
}

const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
const mul = (a: Point, k: number): Point => ({ x: a.x * k, y: a.y * k });
const len = (a: Point) => Math.hypot(a.x, a.y);

/**
 * The filled polygon an underline / strike-out draws for one quad: a strip along the bottom edge
 * (underline) or through the middle (strike-out), thickness ≈ 7 % of the line height, min 0.75 pt.
 * Works for quads at any angle, so markup made by other apps on rotated text still draws correctly.
 */
export function lineStrip(quad: Quad, kind: "underline" | "strikeout"): Point[] {
  const [ul, ur, ll, lr] = quad;
  const upVec = sub(ul, ll);
  const h = len(upVec) || 1;
  const up = mul(upVec, 1 / h);
  const t = Math.max(0.75, h * 0.07);
  let a: Point;
  let b: Point;
  if (kind === "underline") {
    a = add(ll, mul(up, h * 0.04));
    b = add(lr, mul(up, h * 0.04));
  } else {
    a = mul(add(ul, ll), 0.5);
    b = mul(add(ur, lr), 0.5);
    a = add(a, mul(up, -t / 2));
    b = add(b, mul(up, -t / 2));
  }
  return [a, b, add(b, mul(up, t)), add(a, mul(up, t))];
}

/** Drops points closer than `minDist` to the previous kept point (keeps the last point). */
export function simplifyPath(points: readonly Point[], minDist = 0.6): Point[] {
  if (points.length <= 2) return [...points];
  const out: Point[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    if (len(sub(p, out[out.length - 1]!)) >= minDist) out.push(p);
  }
  out.push(points[points.length - 1]!);
  return out;
}

export function inkBounds(paths: readonly (readonly Point[])[], strokeWidth: number): Rect {
  return boundsOfPoints(paths.flat(), strokeWidth / 2 + 1);
}

function pointInPolygon(p: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const ab = sub(b, a);
  const l2 = ab.x * ab.x + ab.y * ab.y;
  if (l2 === 0) return len(sub(p, a));
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / l2));
  return len(sub(p, add(a, mul(ab, t))));
}

const inRect = (p: Point, r: Rect, slop: number) =>
  p.x >= r.x - slop && p.x <= r.x + r.width + slop && p.y >= r.y - slop && p.y <= r.y + r.height + slop;

/** Topmost annotation under `p` (displayed points); `slop` is the touch tolerance in points. */
export function hitTest(annots: readonly Annot[], p: Point, slop: number): Annot | null {
  for (let i = annots.length - 1; i >= 0; i--) {
    const a = annots[i]!;
    if (!inRect(p, a.rect, slop)) continue;
    switch (a.kind) {
      case "highlight":
      case "underline":
      case "strikeout":
        // The whole line box selects, as in PDF Expert, even for a thin underline.
        if ((a.quads ?? []).some((q) => pointInPolygon(p, [q[0], q[1], q[3], q[2]]) || inRect(p, boundsOfPoints(q), slop / 2)))
          return a;
        break;
      case "ink":
        for (const path of a.paths ?? []) {
          for (let k = 0; k < path.length; k++) {
            const d = k === 0 ? len(sub(p, path[0]!)) : distToSegment(p, path[k - 1]!, path[k]!);
            if (d <= (a.strokeWidth ?? 1) / 2 + slop) return a;
          }
        }
        break;
      default:
        return a; // notes and free text: their rect
    }
  }
  return null;
}

/** Splits free text into its hard lines (the line breaks the user typed). */
export function textLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** Default width of a new text box, in points (narrower when the page edge is closer). */
export const FREETEXT_DEFAULT_WIDTH = 220;
/** Narrowest a text box may be resized to, in points. */
export const FREETEXT_MIN_WIDTH = 30;

export type Measure = (s: string, size: number) => number;

/**
 * Word-wraps free text to `width` points (the text box's inner width): each typed line is broken at
 * spaces so it fits, and a single word longer than the box is broken between characters. Typed line
 * breaks and blank lines are kept.
 */
export function wrapText(text: string, width: number, fontSize: number, measure: Measure): string[] {
  const max = Math.max(width, fontSize) + 0.5; // tolerance: boxes sized to their longest line stay one line
  const out: string[] = [];
  for (const hard of textLines(text)) {
    if (measure(hard, fontSize) <= max) {
      out.push(hard);
      continue;
    }
    let line = "";
    for (const word of hard.split(/(?<= )/)) {
      // `word` keeps its trailing space; a line may overflow only by trailing spaces.
      if (measure((line + word).trimEnd(), fontSize) <= max) {
        line += word;
        continue;
      }
      if (line) out.push(line.trimEnd());
      line = "";
      let rest = word;
      while (measure(rest.trimEnd(), fontSize) > max) {
        let n = 1;
        while (n < rest.length && measure(rest.slice(0, n + 1), fontSize) <= max) n++;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** The lines a text box draws: its text wrapped to the box's inner width. */
export function freeTextLines(a: Pick<Annot, "contents" | "rect" | "fontSize">, measure: Measure): string[] {
  return wrapText(a.contents, a.rect.width - 2 * FREETEXT_PADDING, a.fontSize ?? 14, measure);
}

/** Text-box rect with its top-left at `at` and outer width `width`: tall enough for the wrapped text. */
export function freeTextRect(at: Point, text: string, fontSize: number, width: number, measure: Measure): Rect {
  const lines = wrapText(text, width - 2 * FREETEXT_PADDING, fontSize, measure);
  const height = Math.max(1, lines.length) * fontSize * FREETEXT_LINE_HEIGHT;
  return { x: at.x, y: at.y, width, height: height + 2 * FREETEXT_PADDING };
}

/**
 * A text box's width capped at the page's right edge. Boxes made by 1.0.7 (sized to their longest line)
 * can be far wider than the page; they wrap at the edge instead of running off it.
 */
export function clampFreeTextWidth(x: number, width: number, pageWidth: number): number {
  return Math.min(width, Math.max(FREETEXT_MIN_WIDTH * 2, pageWidth - x - 12));
}

/** Width for a new text box at `x` on a page `pageWidth` points wide. */
export function newFreeTextWidth(x: number, pageWidth: number): number {
  return Math.max(FREETEXT_MIN_WIDTH * 2, Math.min(FREETEXT_DEFAULT_WIDTH, pageWidth - x - 12));
}
