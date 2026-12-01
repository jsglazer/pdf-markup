import { mergeLineRects, quadFromRect, type Quad } from "../annotations/model";
import type { Rect } from "../geometry/coords";

/**
 * PDF text selection (Update003 follow-up): every page has an invisible PDF.js text layer, and these
 * helpers turn pointer positions into DOM carets in it and a DOM selection into annotation quads.
 *
 * Hit-testing the text layer means looking through whatever covers it (the Annotate input layer, the live
 * Excalidraw canvas): the page gets the `probing-text` class for the duration of one
 * caretRangeFromPoint call, which CSS uses to make those layers transparent to hit tests.
 */

/** How far (in multiples of the nearest run's height) a press may miss the text and still snap to it. */
const SNAP_LINES = 1.5;

type CaretDoc = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

function rawCaret(clientX: number, clientY: number): Range | null {
  const doc = document as CaretDoc;
  if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(clientX, clientY);
  const pos = doc.caretPositionFromPoint?.(clientX, clientY);
  if (!pos) return null;
  const range = document.createRange();
  range.setStart(pos.offsetNode, pos.offset);
  return range;
}

export function textLayerOf(page: Element): HTMLElement | null {
  return page.querySelector<HTMLElement>(".annot-layer .textLayer");
}

/** The `.page` element under (or nearest vertically to) a client point. */
export function pageAt(clientX: number, clientY: number): HTMLElement | null {
  let best: { el: HTMLElement; d: number } | null = null;
  for (const el of document.querySelectorAll<HTMLElement>(".page[data-page]")) {
    const r = el.getBoundingClientRect();
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const d = dy * 4 + dx;
    if (!best || d < best.d) best = { el, d };
  }
  return best?.el ?? null;
}

/** A caret in `page`'s text layer at a client point, snapping to the nearest text when the point misses it. */
export function caretInPage(page: HTMLElement, clientX: number, clientY: number): Range | null {
  const text = textLayerOf(page);
  if (!text) return null;
  page.classList.add("probing-text");
  try {
    const range = rawCaret(clientX, clientY);
    if (range && text.contains(range.startContainer) && range.startContainer.nodeType === Node.TEXT_NODE) return range;
    return nearestCaret(text, clientX, clientY);
  } finally {
    page.classList.remove("probing-text");
  }
}

export function caretAtPoint(clientX: number, clientY: number): Range | null {
  const page = pageAt(clientX, clientY);
  return page ? caretInPage(page, clientX, clientY) : null;
}

/**
 * A press that misses every text run (in the margin, between lines, past the end of a line) snaps to the
 * nearest run: its start or end when the press is beside it, otherwise the character under the press's x.
 * Null when nothing is close (a scan, or a figure). Call with the page probing (see caretInPage).
 */
export function nearestCaret(text: HTMLElement, clientX: number, clientY: number): Range | null {
  let best: { node: Text; rect: DOMRect; score: number } | null = null;
  for (const span of text.querySelectorAll("span")) {
    const node = span.firstChild;
    if (!(node instanceof Text) || !node.data.trim()) continue;
    const r = span.getBoundingClientRect();
    if (r.height <= 0) continue;
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (dy > r.height * SNAP_LINES) continue;
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const score = dy * 4 + dx; // the same line first, then the closest run along it
    if (!best || score < best.score) best = { node, rect: r, score };
  }
  if (!best) return null;
  const { node, rect } = best;
  const range = document.createRange();
  if (clientX <= rect.left) range.setStart(node, 0);
  else if (clientX >= rect.right) range.setStart(node, node.data.length);
  else {
    const inside = rawCaret(clientX, (rect.top + rect.bottom) / 2);
    if (inside && inside.startContainer === node) return inside;
    range.setStart(node, Math.round((node.data.length * (clientX - rect.left)) / rect.width));
  }
  return range;
}

/** Quads (one per line, displayed page points) covering `range` within one page. */
export function quadsForRangeOnPage(range: Range, page: HTMLElement, pageWidthPt: number): Quad[] {
  const text = textLayerOf(page);
  if (!text || !range.intersectsNode(text)) return [];
  const clip = document.createRange();
  clip.selectNodeContents(text);
  if (range.compareBoundaryPoints(Range.START_TO_START, clip) > 0) clip.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, clip) < 0) clip.setEnd(range.endContainer, range.endOffset);
  const root = page.getBoundingClientRect();
  const zoom = root.width / pageWidthPt || 1;
  const rects: Rect[] = [...clip.getClientRects()].map((r) => ({
    x: (r.left - root.left) / zoom,
    y: (r.top - root.top) / zoom,
    width: r.width / zoom,
    height: r.height / zoom,
  }));
  return mergeLineRects(rects).map(quadFromRect);
}

/** The text selection, split by page, as quads ready for a highlight / underline. */
export function selectionQuads(range: Range, pageWidths: readonly number[]): { page: number; quads: Quad[] }[] {
  const out: { page: number; quads: Quad[] }[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(".page[data-page]")) {
    const page = Number(el.dataset.page);
    const width = pageWidths[page - 1];
    if (!width) continue;
    const quads = quadsForRangeOnPage(range, el, width);
    if (quads.length > 0) out.push({ page, quads });
  }
  return out.sort((a, b) => a.page - b.page);
}

/** The current selection when it lies in PDF text (a text layer), else null. */
export function pdfTextSelection(): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  if (!el?.closest(".textLayer, .page-stack")) return null;
  return range.toString().trim() ? range : null;
}

/** True when a client point lies on (or within `slop` px of) the selected text. */
export function pointInRange(range: Range, clientX: number, clientY: number, slop = 4): boolean {
  return [...range.getClientRects()].some(
    (r) => clientX >= r.left - slop && clientX <= r.right + slop && clientY >= r.top - slop && clientY <= r.bottom + slop,
  );
}

/**
 * Drag-selects PDF text from a pointer press (mouse / ⌥-drag), snapping to the nearest text like the
 * highlight tool. Returns false when there is no text near the press.
 */
export function startTextSelectionDrag(e: PointerEvent | MouseEvent): boolean {
  const anchor = caretAtPoint(e.clientX, e.clientY);
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  if (!anchor) return false;
  const base = { node: anchor.startContainer, offset: anchor.startOffset };
  const move = (ev: PointerEvent) => {
    const caret = caretAtPoint(ev.clientX, ev.clientY);
    if (caret) sel.setBaseAndExtent(base.node, base.offset, caret.startContainer, caret.startOffset);
  };
  const up = () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  return true;
}

/** Selects the word under a client point (double-click on plain text in Reading mode). */
export function selectWordAt(clientX: number, clientY: number): void {
  const caret = caretAtPoint(clientX, clientY);
  const sel = window.getSelection();
  if (!caret || !sel || !(caret.startContainer instanceof Text)) return;
  const node = caret.startContainer;
  const s = node.data;
  let a = caret.startOffset;
  let b = caret.startOffset;
  while (a > 0 && /[\p{L}\p{N}_'-]/u.test(s[a - 1]!)) a--;
  while (b < s.length && /[\p{L}\p{N}_'-]/u.test(s[b]!)) b++;
  if (a === b) return;
  sel.setBaseAndExtent(node, a, node, b);
}
