import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FindBar, FIND_DEBOUNCE_MS, searchHighlights, useFind } from "../src/components/FindBar";
import type { PdfDocumentSource, TextRun } from "../src/pdf/pdfSource";
import { buildPageIndex, findInPage, firstMatchFrom, normalizeQuery } from "../src/search/textSearch";
import { fakePdfSource } from "./fixtures/fakes";

/** A run of `str` at (x, y), 6pt per character, 10pt tall. */
const run = (str: string, x: number, y: number, eol = false): TextRun => ({
  str,
  rect: { x, y, width: str.length * 6, height: 10 },
  ...(eol ? { eol: true } : {}),
});

describe("text search (Update006)", () => {
  it("folds case and collapses whitespace in the query", () => {
    expect(normalizeQuery("  Total \n  COST ")).toBe("total cost");
  });

  it("finds every match on a page, case-insensitively, with one box cut out of the run", () => {
    const index = buildPageIndex([run("The cat sat on the mat.", 100, 50)]);
    const matches = findInPage(index, 3, normalizeQuery("THE"));
    expect(matches).toHaveLength(2);
    expect(matches.every((m) => m.page === 3 && m.rects.length === 1)).toBe(true);
    expect(matches[0]!.rects[0]!.x).toBe(100);
    expect(matches[0]!.rects[0]!.width).toBe(18);
    expect(matches[1]!.rects[0]!.x).toBe(100 + 15 * 6);
  });

  it("matches across runs and across a line end, with a box per run", () => {
    const index = buildPageIndex([run("Total", 10, 10, true), run("cost of", 10, 30)]);
    expect(index.text).toBe("total cost of");
    const [m] = findInPage(index, 1, normalizeQuery("total   cost"));
    expect(m?.rects).toHaveLength(2);
    expect(m!.rects[1]!.width).toBe(4 * 6);
  });

  it("joins a word hyphenated at the end of a line, with a box on each line", () => {
    const index = buildPageIndex([run("added to a re-", 0, 0, true), run("gression.", 0, 20)]);
    expect(index.text).toBe("added to a regression.");
    const [m] = findInPage(index, 1, "regression");
    expect(m?.rects).toHaveLength(2);
    expect(m!.rects[0]!.width).toBe(2 * 6);
    // A hyphen inside a line, or not after a letter, stays.
    expect(buildPageIndex([run("time-series", 0, 0, true), run("x", 0, 20)]).text).toBe("time-series x");
    expect(buildPageIndex([run("1 -", 0, 0, true), run("2", 0, 20)]).text).toBe("1 - 2");
  });

  it("joins runs split inside a word without inventing a space", () => {
    const index = buildPageIndex([run("Hel", 0, 0), run("lo world", 18, 0)]);
    expect(findInPage(index, 1, "hello")).toHaveLength(1);
  });

  it("finds nothing for an empty query or a page without text", () => {
    expect(findInPage(buildPageIndex([run("abc", 0, 0)]), 1, "")).toEqual([]);
    expect(findInPage(buildPageIndex([]), 1, "abc")).toEqual([]);
  });

  it("starts at the first match on or after the page in view, wrapping to the start", () => {
    const m = (page: number) => ({ page, rects: [] });
    const all = [m(1), m(4), m(9)];
    expect(firstMatchFrom(all, 3)).toBe(1);
    expect(firstMatchFrom(all, 9)).toBe(2);
    expect(firstMatchFrom(all, 10)).toBe(0);
  });
});

function sourceWithText(pages: Record<number, TextRun[]>): PdfDocumentSource {
  const base = fakePdfSource([1, 2, 3, 4].map(() => ({ width: 600, height: 800 })));
  return { ...base, getTextRuns: async (p) => pages[p] ?? [] };
}

function Harness({ source, goTo, currentPage = 1 }: { source: PdfDocumentSource; goTo: (p: number, y?: number) => void; currentPage?: number }) {
  const find = useFind(source, currentPage, goTo);
  const hl = searchHighlights(find.state);
  return (
    <div>
      <button type="button" onClick={find.openBar}>
        open
      </button>
      {find.state.open && <FindBar state={find.state} onQuery={find.setQuery} onNext={find.next} onPrevious={find.previous} onClose={find.close} />}
      <output data-testid="hl">{hl ? [...hl.byPage.keys()].join(",") + "|" + (hl.current?.page ?? "") : "none"}</output>
    </div>
  );
}

describe("find bar (Update006)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("searches every page, shows the first match from the page in view, and steps with Enter / ⇧Enter", async () => {
    vi.useFakeTimers();
    const goTo = vi.fn();
    const source = sourceWithText({ 1: [run("alpha beta", 0, 100)], 3: [run("beta gamma", 0, 200)], 4: [run("no match", 0, 0)] });
    render(<Harness source={source} goTo={goTo} currentPage={2} />);
    fireEvent.click(screen.getByText("open"));
    const field = screen.getByLabelText("Find in document");
    fireEvent.change(field, { target: { value: "BETA" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FIND_DEBOUNCE_MS + 10);
    });
    expect(screen.getByText("2 of 2")).toBeTruthy();
    expect(goTo).toHaveBeenLastCalledWith(3, expect.any(Number));
    expect(screen.getByTestId("hl").textContent).toBe("1,3|3");

    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("1 of 2")).toBeTruthy();
    expect(goTo).toHaveBeenLastCalledWith(1, expect.any(Number));
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(screen.getByText("2 of 2")).toBeTruthy();

    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByLabelText("Find in document")).toBeNull();
    expect(screen.getByTestId("hl").textContent).toBe("none");
  });

  it("says Not found when nothing matches", async () => {
    vi.useFakeTimers();
    render(<Harness source={sourceWithText({ 1: [run("alpha", 0, 0)] })} goTo={() => undefined} />);
    fireEvent.click(screen.getByText("open"));
    fireEvent.change(screen.getByLabelText("Find in document"), { target: { value: "zeta" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FIND_DEBOUNCE_MS + 10);
    });
    expect(screen.getByText("Not found")).toBeTruthy();
  });
});

describe("reading page text in WebKit (Update006 fix)", () => {
  it("reads PDF.js's text stream without ReadableStream async iteration", async () => {
    const { readTextItems } = await import("../src/pdf/textStream");
    const chunks = [{ items: [{ str: "alpha" }, { str: "" }] }, { items: [{ str: "beta" }] }];
    const proto = ReadableStream.prototype as unknown as Record<symbol, unknown>;
    const saved = proto[Symbol.asyncIterator];
    delete proto[Symbol.asyncIterator]; // as in WKWebView
    try {
      const page = {
        streamTextContent: () =>
          new ReadableStream({
            start(c) {
              for (const chunk of chunks) c.enqueue(chunk);
              c.close();
            },
          }),
      };
      const items = await readTextItems(page as never);
      expect(items.map((i) => ("str" in i ? i.str : ""))).toEqual(["alpha", "", "beta"]);
    } finally {
      if (saved) proto[Symbol.asyncIterator] = saved;
    }
  });
});
