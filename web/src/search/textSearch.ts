import type { Rect } from "../geometry/coords";
import type { TextRun } from "../pdf/pdfSource";

/**
 * Find in document (Update006): plain-text search over each page's PDF.js text runs.
 *
 * A page's runs are joined into one searchable string, in which runs that end a line count as one space
 * (or, after a word hyphenated at the line end, as nothing: the hyphen is dropped),
 * whitespace collapses to one space and letters fold to lower case. So "Total  cost" finds "total cost"
 * even when the two words sit in separate runs or on separate lines. Every character of that string
 * remembers the run and offset it came from, so a match turns back into boxes on the page: one box per
 * run the match touches, cut out of the run's box in proportion to the characters it covers.
 */

/** One page's searchable text and, per character, where it came from (null: a line break turned into a space). */
export interface PageTextIndex {
  text: string;
  origin: ({ run: number; offset: number } | null)[];
  runs: readonly TextRun[];
}

/** One match: its page and its boxes in displayed page points (top-left origin). */
export interface SearchMatch {
  page: number;
  rects: Rect[];
}

const WS = /\s/;
/** A letter, then a hyphen (also a soft or Unicode hyphen) that closes the line; the match starts at the letter. */
const HYPHENATED = /\p{L}[-\u00ad\u2010]\s*$/u;

/** Lower-cased, whitespace collapsed to single spaces, trimmed: how both the query and the page text are compared. */
export function normalizeQuery(query: string): string {
  return query.replace(/\s+/g, " ").trim().toLowerCase();
}

export function buildPageIndex(runs: readonly TextRun[]): PageTextIndex {
  let text = "";
  const origin: PageTextIndex["origin"] = [];
  const push = (ch: string, at: { run: number; offset: number } | null) => {
    if (WS.test(ch)) {
      if (text.length === 0 || text.endsWith(" ")) return;
      text += " ";
      origin.push(at);
      return;
    }
    // toLowerCase can change the length (e.g. "İ"); keep one origin per resulting character.
    for (const c of ch.toLowerCase()) {
      text += c;
      origin.push(at);
    }
  };
  runs.forEach((run, r) => {
    // A word hyphenated at the end of a line ("re-" / "gression") joins the next line without the hyphen,
    // as in PDF.js's own viewer, so "regression" finds it.
    const hyphen = run.eol ? HYPHENATED.exec(run.str) : null;
    const end = hyphen ? hyphen.index + 1 : run.str.length;
    let offset = 0;
    for (const ch of run.str) {
      if (offset >= end) break;
      push(ch, { run: r, offset });
      offset += ch.length;
    }
    if (run.eol && !hyphen) push(" ", null);
  });
  return { text, origin, runs };
}

/** Every match of `query` (already normalised) in the page, in reading order, non-overlapping. */
export function findInPage(index: PageTextIndex, page: number, query: string): SearchMatch[] {
  if (!query) return [];
  const out: SearchMatch[] = [];
  let from = 0;
  for (;;) {
    const at = index.text.indexOf(query, from);
    if (at < 0) break;
    const rects = matchRects(index, at, at + query.length);
    if (rects.length > 0) out.push({ page, rects });
    from = at + query.length;
  }
  return out;
}

/** The boxes covered by the characters [start, end) of the page string: one per run touched. */
function matchRects(index: PageTextIndex, start: number, end: number): Rect[] {
  const spans = new Map<number, { first: number; last: number }>();
  for (let i = start; i < end; i++) {
    const o = index.origin[i];
    if (!o) continue;
    const s = spans.get(o.run);
    if (!s) spans.set(o.run, { first: o.offset, last: o.offset });
    else {
      s.first = Math.min(s.first, o.offset);
      s.last = Math.max(s.last, o.offset);
    }
  }
  const rects: Rect[] = [];
  for (const [r, { first, last }] of spans) {
    const run = index.runs[r]!;
    const len = Math.max(1, run.str.length);
    const charW = run.rect.width / len;
    // The run box spans baseline to ascent: extend it down a little so descenders sit inside the mark.
    const pad = run.rect.height * 0.2;
    rects.push({
      x: run.rect.x + charW * first,
      y: run.rect.y - pad * 0.25,
      width: Math.max(charW * (last + 1 - first), 1),
      height: run.rect.height + pad * 1.25,
    });
  }
  return rects;
}

/** Index of the first match on or after `page` (wrapping to the start), or 0. */
export function firstMatchFrom(matches: readonly SearchMatch[], page: number): number {
  const i = matches.findIndex((m) => m.page >= page);
  return i < 0 ? 0 : i;
}
