import type { Annot, AnnotKind, Quad } from "../annotations/model";
import { isEquationElement, isMarkdownElement } from "../equations/equationData";
import type { TextRun } from "../pdf/pdfSource";
import type { SidecarElement } from "../sidecar/schema";

/**
 * Pure helpers for the sidebar (Update004): what each Annotations / Markup row says. No DOM, so they are
 * tested headlessly.
 */

export const ANNOT_KIND_LABEL: Record<AnnotKind, string> = {
  highlight: "Highlight",
  underline: "Underline",
  strikeout: "Strike-out",
  note: "Note",
  ink: "Pen",
  freetext: "Text box",
};

/** Collapses whitespace and cuts `text` to `max` characters with an ellipsis. */
export function snippet(text: string, max = 80): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * The page text a text-markup annotation covers: for each quad, the part of every text run on the same
 * line inside the quad's horizontal extent (characters apportioned by width). Approximate by design: it
 * labels a list row, it is never written anywhere.
 */
export function textUnderQuads(runs: readonly TextRun[], quads: readonly Quad[]): string {
  const parts: string[] = [];
  for (const q of quads) {
    const xs = q.map((p) => p.x);
    const ys = q.map((p) => p.y);
    const qx1 = Math.min(...xs);
    const qx2 = Math.max(...xs);
    const qy1 = Math.min(...ys);
    const qy2 = Math.max(...ys);
    const line: { x: number; s: string }[] = [];
    for (const r of runs) {
      const { x, y, width, height } = r.rect;
      if (width <= 0 || !r.str) continue;
      const overlapY = Math.min(y + height, qy2) - Math.max(y, qy1);
      if (overlapY < Math.min(height, qy2 - qy1) * 0.5) continue;
      const from = Math.max(x, qx1);
      const to = Math.min(x + width, qx2);
      if (to - from <= 0) continue;
      const n = r.str.length;
      const a = Math.max(0, Math.round(((from - x) / width) * n));
      const b = Math.min(n, Math.round(((to - x) / width) * n));
      if (b > a) line.push({ x: from, s: r.str.slice(a, b) });
    }
    line.sort((p, r) => p.x - r.x);
    const text = line.map((p) => p.s).join(" ").trim();
    if (text) parts.push(text);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** What an annotation row shows: its comment / text, else the text it marks (if known). */
export function annotSummary(a: Annot, marked: string | undefined): string {
  if (a.contents.trim()) return snippet(a.contents);
  if (marked) return snippet(marked);
  return "";
}

export interface MarkupPageSummary {
  page: number;
  count: number;
  /** e.g. "3 drawings, 1 text, 1 equation". */
  kinds: string;
  /** The text of the page's text elements, Markdown notes and equations, joined. */
  text: string;
}

const TYPE_LABEL: Record<string, [string, string]> = {
  freedraw: ["drawing", "drawings"],
  line: ["line", "lines"],
  arrow: ["arrow", "arrows"],
  rectangle: ["shape", "shapes"],
  ellipse: ["shape", "shapes"],
  diamond: ["shape", "shapes"],
  text: ["text", "texts"],
  image: ["image", "images"],
  equation: ["equation", "equations"],
  markdown: ["note", "notes"],
};

/** One row per page with Excalidraw markup. Deleted elements and text bound inside shapes count once (their container). */
export function markupSummary(page: number, elements: readonly SidecarElement[]): MarkupPageSummary | null {
  const counts = new Map<string, number>();
  const texts: string[] = [];
  let count = 0;
  for (const el of elements) {
    const e = el as Record<string, unknown>;
    if (e.isDeleted === true) continue;
    let type = typeof e.type === "string" ? e.type : "other";
    if (isEquationElement(el)) {
      type = "equation";
      texts.push(`$${el.customData.latex}$`);
    } else if (isMarkdownElement(el)) {
      type = "markdown";
      texts.push(el.customData.markdown);
    } else if (type === "text" && typeof e.text === "string") {
      texts.push(e.text);
      if (typeof e.containerId === "string" && e.containerId) continue; // a label inside a shape
    }
    count += 1;
    const label = (TYPE_LABEL[type] ?? ["element", "elements"])[0];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (count === 0) return null;
  const plural = (label: string, n: number) => {
    const entry = Object.values(TYPE_LABEL).find(([one]) => one === label);
    return n === 1 ? label : (entry?.[1] ?? `${label}s`);
  };
  const kinds = [...counts.entries()].map(([label, n]) => `${n} ${plural(label, n)}`).join(", ");
  return { page, count, kinds, text: snippet(texts.join(" · "), 120) };
}
