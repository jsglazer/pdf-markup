import type { TextRun } from "../pdf/pdfSource";

/**
 * Update009: printed page numbers, the text column for Fit Text, and the page-navigation keys. Pure functions, so they are unit-tested without a DOM.
 */

/** The printed (nominal) number of `page` when the PDF labels its pages and the label differs from the real page number; otherwise null. */
export function printedLabel(labels: readonly string[] | null | undefined, page: number): string | null {
  const label = labels?.[page - 1]?.trim();
  if (!label || label === String(page)) return null;
  return label;
}

/** The page the page box asks for: a real page number, or else a printed label ("iv", "A-3"), compared case-insensitively. Null when neither matches. */
export function pageForInput(input: string, labels: readonly string[] | null | undefined, pageCount: number): number | null {
  const text = input.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const wanted = text.toLowerCase();
  const index = labels?.findIndex((l) => l.trim().toLowerCase() === wanted) ?? -1;
  return index >= 0 && index < pageCount ? index + 1 : null;
}

/** Horizontal extent of the text on a page, in page points: from the leftmost run to the rightmost. Null when the page has no text (a scan). */
export function textColumn(runs: readonly TextRun[], pageWidth: number): { left: number; right: number } | null {
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (!run.str.trim() || run.rect.width <= 0) continue;
    left = Math.min(left, Math.max(0, run.rect.x));
    right = Math.max(right, Math.min(pageWidth, run.rect.x + run.rect.width));
  }
  return right - left > 1 ? { left, right } : null;
}

export type NavKey = "top" | "end" | "previousPage" | "nextPage";

/** Home / ⌘↑ go to the top of the file, End / ⌘↓ to the end, ⌥↑ / ⌥↓ one page up or down. */
export function navKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): NavKey | null {
  if (e.shiftKey || e.ctrlKey) return null;
  const plain = !e.metaKey && !e.altKey;
  if (plain && e.key === "Home") return "top";
  if (plain && e.key === "End") return "end";
  if (e.metaKey && !e.altKey && e.key === "ArrowUp") return "top";
  if (e.metaKey && !e.altKey && e.key === "ArrowDown") return "end";
  if (e.altKey && !e.metaKey && e.key === "ArrowUp") return "previousPage";
  if (e.altKey && !e.metaKey && e.key === "ArrowDown") return "nextPage";
  return null;
}
