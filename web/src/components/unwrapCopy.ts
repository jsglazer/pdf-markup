/**
 * Copy Unwrapped (Update008): copies selected PDF text with the PDF's line breaks taken out, so a paragraph
 * pastes as one line. Paragraph breaks stay (as a blank line). ⌘C and Copy keep the text as laid out.
 *
 * Two steps: `selectionLayoutText` reads the selected text-layer runs and their positions and writes them
 * as lines ("\n") and paragraphs ("\n\n"); `unwrapText` then joins the lines of each paragraph.
 */

/** Joins the lines of each paragraph; blank lines separate paragraphs and are kept as one blank line. */
export function unwrapText(text: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t ]*\n+/)
    .map(joinLines)
    .filter((p) => p.length > 0);
  return paragraphs.join("\n\n");
}

/**
 * A line that ends in a hyphen after a letter: when the next line starts with a lowercase letter the word
 * was split ("regres-" + "sion" → "regression") and the hyphen goes; before a capital or a digit it stays
 * ("Fisher-" + "Yates" → "Fisher-Yates"). A soft hyphen always goes; a dash joins without a space.
 */
function joinLines(paragraph: string): string {
  let out = "";
  for (const raw of paragraph.split("\n")) {
    const line = raw.replace(/[ \t ]+/g, " ").trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    if (out.endsWith("­")) out = out.slice(0, -1) + line;
    else if (/\p{L}-$/u.test(out)) out = /^\p{Ll}/u.test(line) ? out.slice(0, -1) + line : out + line;
    else if (/[–—/]$/.test(out)) out += line;
    else out += " " + line;
  }
  return out.replace(/­/g, "");
}

interface Piece {
  text: string;
  rect: DOMRect;
  page: Element | null;
}

interface Line {
  text: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
  page: Element | null;
}

/** The selected text in PDF layout: one "\n" per line of the page, "\n\n" where a paragraph ends. */
export function selectionLayoutText(range: Range): string {
  const lines = selectionLines(range);
  if (lines.length === 0) return "";
  let out = lines[0]!.text;
  for (let i = 1; i < lines.length; i++) {
    out += (paragraphBreak(lines, i) ? "\n\n" : "\n") + lines[i]!.text;
  }
  return out;
}

/** The selection's text with its lines unwrapped. Falls back to the browser's text when no run is found. */
export function unwrappedSelectionText(range: Range): string {
  const layout = selectionLayoutText(range);
  return unwrapText(layout.trim() ? layout : selectionString(range));
}

function selectionString(range: Range): string {
  const sel = window.getSelection();
  if (!sel) return range.toString();
  const saved = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  sel.removeAllRanges();
  sel.addRange(range);
  const text = sel.toString();
  sel.removeAllRanges();
  if (saved) sel.addRange(saved);
  return text || range.toString();
}

/** Each selected text node of a text layer, clipped to the range, with where it sits on screen. */
function selectionPieces(range: Range): Piece[] {
  const root = range.commonAncestorContainer;
  const pieces: Piece[] = [];
  const visit = (node: Text) => {
    if (!range.intersectsNode(node)) return;
    const el = node.parentElement;
    if (!el?.closest(".textLayer")) return;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    if (end <= start) return;
    const text = node.data.slice(start, end);
    const clip = document.createRange();
    clip.setStart(node, start);
    clip.setEnd(node, end);
    const rect = clip.getBoundingClientRect();
    if (rect.height <= 0 && !text.trim()) return;
    pieces.push({ text, rect, page: el.closest(".page") });
  };
  if (root instanceof Text) {
    visit(root);
    return pieces;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) visit(n as Text);
  return pieces;
}

/** Groups the pieces into lines: a new line starts on another page or when a run's middle leaves the line's band. */
function selectionLines(range: Range): Line[] {
  const lines: Line[] = [];
  let line: Line | null = null;
  for (const p of selectionPieces(range)) {
    const r = p.rect;
    const mid = (r.top + r.bottom) / 2;
    const sameLine =
      line !== null && line.page === p.page && (r.height <= 0 || (mid > line.top && mid < line.bottom && r.left >= line.left - r.height));
    if (line && sameLine) {
      if (r.height > 0) {
        const gap = r.left - line.right;
        if (gap > 0.15 * Math.max(r.height, line.height) && !/\s$/.test(line.text) && !/^\s/.test(p.text)) line.text += " ";
        line.right = Math.max(line.right, r.right);
        line.top = Math.min(line.top, r.top);
        line.bottom = Math.max(line.bottom, r.bottom);
        line.height = Math.max(line.height, r.height);
      }
      line.text += p.text;
      continue;
    }
    if (r.height <= 0) continue; // whitespace between lines
    line = { text: p.text, top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, page: p.page };
    lines.push(line);
  }
  return lines.filter((l) => l.text.trim());
}

/**
 * Whether a paragraph ends before line `i`: on the same page, a vertical gap well beyond the line spacing,
 * a first-line indent, or a short previous line that ends a sentence. A page or column change continues
 * the paragraph.
 */
function paragraphBreak(lines: Line[], i: number): boolean {
  const prev = lines[i - 1]!;
  const cur = lines[i]!;
  if (prev.page !== cur.page) return false;
  if (cur.top < prev.top) return false; // next column
  const h = Math.min(prev.height, cur.height) || 1;
  const block = lines.filter((l) => l.page === cur.page && Math.abs(l.left - cur.left) < 20 * h);
  const right = Math.max(...block.map((l) => l.right));
  const left = Math.min(...block.slice(1).map((l) => l.left), cur.left);
  const gaps = lines
    .slice(1)
    .map((l, k) => (l.page === lines[k]!.page && l.top > lines[k]!.top ? l.top - lines[k]!.bottom : NaN))
    .filter((g) => !Number.isNaN(g))
    .sort((a, b) => a - b);
  const usual = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)]! : 0.25 * h;
  const gap = cur.top - prev.bottom;
  if (gap > Math.max(usual + 0.5 * h, 0.75 * h)) return true;
  if (i > 1 && cur.left > left + 1.2 * h && cur.left - left < 6 * h) return true;
  return prev.right < right - 2.5 * h && /[.!?:]["'’”)\]]?\s*$/.test(prev.text);
}

/** Puts plain text on the clipboard from a user gesture: a copy event first, the async clipboard if that fails. */
export function copyPlainText(text: string): void {
  let done = false;
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
    done = true;
  };
  window.addEventListener("copy", onCopy, true);
  try {
    document.execCommand("copy");
  } catch {
    done = false;
  } finally {
    window.removeEventListener("copy", onCopy, true);
  }
  if (!done) void navigator.clipboard?.writeText(text).catch(() => undefined);
}
