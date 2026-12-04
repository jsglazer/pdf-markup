import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Rect } from "../geometry/coords";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import { buildPageIndex, findInPage, firstMatchFrom, normalizeQuery, type PageTextIndex, type SearchMatch } from "../search/textSearch";

/** Typing pauses this long before the document is searched again. */
export const FIND_DEBOUNCE_MS = 150;
/** Matches found so far are shown every this many pages, so a long document fills in as it is searched. */
const PROGRESS_PAGES = 8;

/** What the pages draw: every match's boxes by page, and the boxes of the current match. */
export interface SearchHighlights {
  byPage: ReadonlyMap<number, readonly Rect[]>;
  current: SearchMatch | null;
}

export interface FindState {
  open: boolean;
  query: string;
  matches: readonly SearchMatch[];
  /** Index into `matches` of the current match, or -1 when there is none. */
  current: number;
  /** The document is still being searched for the current query. */
  searching: boolean;
  /** Bumped to focus and select the find field (⌘F while the bar is already open). */
  focusNonce: number;
  /** Bumped to scroll the current match into view. */
  showNonce: number;
}

/**
 * Find in document (Update006). Owns the find bar's state, searches every page's text (each page's
 * text is read once per document and kept), and moves through the matches. `goTo` scrolls a match
 * into view; `currentPage` picks the first match shown for a new query (the first one from this page on).
 */
export function useFind(source: PdfDocumentSource | null, currentPage: number, goTo: (page: number, y?: number) => void) {
  const [state, setState] = useState<FindState>({ open: false, query: "", matches: [], current: -1, searching: false, focusNonce: 0, showNonce: 0 });
  const indexes = useMemo(() => new Map<number, PageTextIndex>(), [source]);
  const pageRef = useRef(currentPage);
  pageRef.current = currentPage;
  const goToRef = useRef(goTo);
  goToRef.current = goTo;

  // A new document starts with the bar closed.
  useEffect(() => {
    setState((s) => ({ ...s, open: false, query: "", matches: [], current: -1, searching: false }));
  }, [source]);

  // Scroll the current match into view when asked to (a new search's first match, next, previous).
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    const s = stateRef.current;
    const m = s.matches[s.current];
    if (m) goToRef.current(m.page, Math.min(...m.rects.map((r) => r.y)));
  }, [state.showNonce]);

  // Search the whole document for the query, page by page (debounced; a newer query cancels this one).
  const { query, open } = state;
  useEffect(() => {
    const q = normalizeQuery(query);
    if (!open || !source || !q) {
      setState((s) => (s.matches.length || s.searching || s.current !== -1 ? { ...s, matches: [], current: -1, searching: false } : s));
      return;
    }
    let cancelled = false;
    setState((s) => ({ ...s, searching: true, matches: [], current: -1 }));
    const timer = setTimeout(async () => {
      const startPage = pageRef.current;
      const found: SearchMatch[] = [];
      let shown = false;
      const publish = (done: boolean) => {
        const matches = found.slice();
        // Keep the current match while results fill in; pick one (and show it) the first time there is
        // one on or after the page in view, or when the search ends.
        const pick = !shown && matches.length > 0 && (done || matches.some((m) => m.page >= startPage));
        if (pick) shown = true;
        const first = pick ? firstMatchFrom(matches, startPage) : -1;
        setState((s) => {
          const current = pick ? first : s.current;
          return {
            ...s,
            matches,
            current: matches.length && current >= 0 ? Math.min(current, matches.length - 1) : -1,
            searching: !done,
            showNonce: pick ? s.showNonce + 1 : s.showNonce,
          };
        });
      };
      const pageCount = source.pageSizes.length;
      for (let page = 1; page <= pageCount; page++) {
        let index = indexes.get(page);
        if (!index) {
          const runs = source.getTextRuns
            ? await source.getTextRuns(page).catch((error: unknown) => {
                console.error(`find: could not read the text of page ${page}`, error);
                return [];
              })
            : [];
          if (cancelled) return;
          index = buildPageIndex(runs);
          indexes.set(page, index);
        }
        found.push(...findInPage(index, page, q));
        if (page % PROGRESS_PAGES === 0 && page < pageCount) publish(false);
      }
      if (!cancelled) publish(true);
    }, FIND_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, open, source, indexes]);

  const step = useCallback(
    (delta: 1 | -1) => {
      setState((s) => {
        if (!s.open) return { ...s, open: true, focusNonce: s.focusNonce + 1 };
        if (s.matches.length === 0) return s;
        const from = s.current >= 0 ? s.current : delta === 1 ? -1 : 0;
        const current = (from + delta + s.matches.length) % s.matches.length;
        return { ...s, current, showNonce: s.showNonce + 1 };
      });
    },
    [],
  );

  return {
    state,
    /** ⌘F: open the bar (or, already open, focus and select its field). */
    openBar: useCallback(() => setState((s) => ({ ...s, open: true, focusNonce: s.focusNonce + 1 })), []),
    close: useCallback(() => setState((s) => ({ ...s, open: false })), []),
    setQuery: useCallback((query: string) => setState((s) => ({ ...s, query })), []),
    next: useCallback(() => step(1), [step]),
    previous: useCallback(() => step(-1), [step]),
  };
}

/** The boxes each page draws for the find bar's matches (none while it is closed). */
export function searchHighlights(state: FindState): SearchHighlights | null {
  if (!state.open || state.matches.length === 0) return null;
  const byPage = new Map<number, Rect[]>();
  for (const m of state.matches) {
    const list = byPage.get(m.page);
    if (list) list.push(...m.rects);
    else byPage.set(m.page, [...m.rects]);
  }
  return { byPage, current: state.matches[state.current] ?? null };
}

interface BarProps {
  state: FindState;
  onQuery: (q: string) => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

/** The find bar under the toolbar: field, "3 of 17", previous / next, Done. */
export function FindBar({ state, onQuery, onNext, onPrevious, onClose }: BarProps) {
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [state.focusNonce]);

  const q = normalizeQuery(state.query);
  const status = !q
    ? ""
    : state.matches.length > 0
      ? state.current >= 0
        ? `${state.current + 1} of ${state.matches.length}${state.searching ? "…" : ""}`
        : `${state.matches.length} found…`
      : state.searching
        ? "Searching…"
        : "Not found";

  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        type="search"
        className="find-field"
        placeholder="Find in document"
        aria-label="Find in document"
        value={state.query}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrevious();
            else onNext();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      />
      <span className={`find-status${q && !state.searching && state.matches.length === 0 ? " none" : ""}`} aria-live="polite">
        {status}
      </span>
      <button type="button" onClick={onPrevious} disabled={state.matches.length === 0} aria-label="Previous match" title="Previous match (⇧⌘G)">
        ‹
      </button>
      <button type="button" onClick={onNext} disabled={state.matches.length === 0} aria-label="Next match" title="Next match (⌘G)">
        ›
      </button>
      <button type="button" onClick={onClose}>
        Done
      </button>
    </div>
  );
}

/** The match boxes on one page, positioned in percentages of the page so they follow the zoom. */
export function SearchLayer({ rects, current, width, height }: { rects: readonly Rect[]; current: readonly Rect[] | null; width: number; height: number }) {
  const box = (r: Rect, i: number, cls: string) => (
    <div
      key={`${cls}-${i}`}
      className={cls}
      style={{ left: `${(r.x / width) * 100}%`, top: `${(r.y / height) * 100}%`, width: `${(r.width / width) * 100}%`, height: `${(r.height / height) * 100}%` }}
    />
  );
  return (
    <div className="search-layer" aria-hidden="true">
      {rects.map((r, i) => box(r, i, "search-hit"))}
      {current?.map((r, i) => box(r, i, "search-hit current"))}
    </div>
  );
}
