import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { quadFromRect, type Annot } from "../src/annotations/model";
import { addBookmark, bookmarkList, flattenOutline, removeOutlineItem, updateOutlineItem, type OutlineItem } from "../src/annotations/outline";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { FingerPan, noteStylus, resetStylusSeen, routePointer, stylusSeen } from "../src/components/inputRouting";
import { annotSummary, markupSummary, snippet, textUnderQuads } from "../src/components/sidebarData";
import { DocumentController } from "../src/controller/documentController";
import { element, FakeScheduler, fakePdfSource } from "./fixtures/fakes";

const N = (s: string) => PDFName.of(s);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * Three pages and an outline as another app would write it:
 *   Chapter 1 (→ p1, explicit /Dest, coloured)
 *     Section 1.1 (→ p2, /A GoTo with a named destination in the /Names tree)
 *   Chapter 2 (→ p3, old-style /Dests name)
 *   Website (URI action, no page)
 */
async function pdfWithOutline(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const pages = [doc.addPage([612, 792]), doc.addPage([612, 792]), doc.addPage([612, 792])];
  const ctx = doc.context;
  const root = ctx.obj({ Type: "Outlines" });
  const rootRef = ctx.register(root);
  const ch1 = ctx.obj({ Title: PDFString.of("Chapter 1"), Parent: rootRef, Dest: ctx.obj([pages[0]!.ref, N("Fit")]), C: ctx.obj([1, 0, 0]) });
  const ch1Ref = ctx.register(ch1);
  const sec = ctx.obj({ Title: PDFHexString.fromText("Section 1.1 – intro"), Parent: ch1Ref, A: ctx.obj({ S: "GoTo", D: PDFString.of("sec11") }) });
  const secRef = ctx.register(sec);
  const ch2 = ctx.obj({ Title: PDFString.of("Chapter 2"), Parent: rootRef, Dest: N("ch2") });
  const ch2Ref = ctx.register(ch2);
  const web = ctx.obj({ Title: PDFString.of("Website"), Parent: rootRef, A: ctx.obj({ S: "URI", URI: PDFString.of("https://example.invalid/") }) });
  const webRef = ctx.register(web);
  ch1.set(N("First"), secRef);
  ch1.set(N("Last"), secRef);
  ch1.set(N("Count"), PDFNumber.of(1));
  ch1.set(N("Next"), ch2Ref);
  ch2.set(N("Prev"), ch1Ref);
  ch2.set(N("Next"), webRef);
  web.set(N("Prev"), ch2Ref);
  root.set(N("First"), ch1Ref);
  root.set(N("Last"), webRef);
  root.set(N("Count"), PDFNumber.of(4));
  doc.catalog.set(N("Outlines"), rootRef);
  doc.catalog.set(N("Names"), ctx.obj({ Dests: ctx.obj({ Names: ctx.obj([PDFString.of("sec11"), ctx.obj([pages[1]!.ref, N("Fit")])]) }) }));
  doc.catalog.set(N("Dests"), ctx.obj({ ch2: ctx.obj([pages[2]!.ref, N("Fit")]) }));
  return doc.save();
}

/** Reads the outline of `bytes` back as titles / pages, through a fresh AnnotatedPdf. */
async function reread(bytes: Uint8Array): Promise<OutlineItem[]> {
  return (await AnnotatedPdf.load(bytes)).outline!.initial;
}

const shape = (items: readonly OutlineItem[]): unknown[] => items.map((i) => [i.title, i.page, ...(i.children.length ? [shape(i.children)] : [])]);

describe("outline: reading another app's bookmarks", () => {
  it("resolves explicit, GoTo-named, old-style named and non-page entries", async () => {
    const outline = await reread(await pdfWithOutline());
    expect(shape(outline)).toEqual([["Chapter 1", 1, [["Section 1.1 – intro", 2]]], ["Chapter 2", 3], ["Website", null]]);
    expect(outline[0]!.open).toBe(true);
  });

  it("survives a cyclic outline", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const root = ctx.obj({ Type: "Outlines" });
    const rootRef = ctx.register(root);
    const a = ctx.obj({ Title: PDFString.of("A"), Parent: rootRef, Dest: ctx.obj([page.ref, N("Fit")]) });
    const aRef = ctx.register(a);
    a.set(N("Next"), aRef); // points at itself
    root.set(N("First"), aRef);
    doc.catalog.set(N("Outlines"), rootRef);
    expect(shape(await reread(await doc.save()))).toEqual([["A", 1]]);
  });
});

describe("outline: tree edits", () => {
  const item = (id: string, page: number | null, children: OutlineItem[] = []): OutlineItem => ({ id, title: id, page, children, open: true });
  const tree = [item("a", 1, [item("a1", 2), item("a2", 4)]), item("b", 5), item("w", null)];

  it("lists bookmarks by page, skipping entries without a page", () => {
    expect(bookmarkList(tree).map((i) => i.id)).toEqual(["a", "a1", "a2", "b"]);
    expect(flattenOutline(tree).map((f) => f.depth)).toEqual([0, 1, 1, 0, 0]);
  });

  it("adds a top-level bookmark in page order", () => {
    expect(addBookmark(tree, item("n", 3)).map((i) => i.id)).toEqual(["a", "n", "b", "w"]);
    expect(addBookmark(tree, item("n", 9)).map((i) => i.id)).toEqual(["a", "b", "n", "w"]);
    expect(addBookmark([], item("n", 1)).map((i) => i.id)).toEqual(["n"]);
  });

  it("deleting an entry moves its children up into its place", () => {
    expect(shape(removeOutlineItem(tree, "a"))).toEqual([["a1", 2], ["a2", 4], ["b", 5], ["w", null]]);
    expect(shape(updateOutlineItem(tree, "a2", (i) => ({ ...i, title: "renamed" })))[0]).toEqual(["a", 1, [["a1", 2], ["renamed", 4]]]);
  });
});

describe("outline: writing into the PDF", () => {
  it("leaves the outline objects untouched when nothing changed", async () => {
    const bytes = await pdfWithOutline();
    const annotated = await AnnotatedPdf.load(bytes);
    const out = await annotated.save([], annotated.outline!.initial);
    const doc = await PDFDocument.load(out);
    const root = doc.context.lookup(doc.catalog.get(N("Outlines")), PDFDict);
    const first = doc.context.lookup(root.get(N("First")), PDFDict);
    // Still the original PDFString title and /Dest; no rewrite happened.
    expect(first.get(N("Title"))).toBeInstanceOf(PDFString);
  });

  it("adds, renames, retargets and deletes; other entries keep their own data", async () => {
    const annotated = await AnnotatedPdf.load(await pdfWithOutline());
    const ol = annotated.outline!;
    let items = ol.initial;
    const [ch1, ch2, web] = items as [OutlineItem, OutlineItem, OutlineItem];
    items = addBookmark(items, { id: ol.newId(), title: "My bookmark", page: 2, children: [], open: false });
    items = updateOutlineItem(items, ch2.id, (i) => ({ ...i, title: "Chapter Two", page: 1 }));
    items = removeOutlineItem(items, ch1.id);
    const out = await annotated.save([], items);

    const again = await reread(out);
    expect(shape(again)).toEqual([["Section 1.1 – intro", 2], ["My bookmark", 2], ["Chapter Two", 1], ["Website", null]]);

    const doc = await PDFDocument.load(out);
    const ctx = doc.context;
    const root = ctx.lookup(doc.catalog.get(N("Outlines")), PDFDict);
    expect(ctx.lookup(root.get(N("Count")), PDFNumber).asNumber()).toBe(4);
    // The website entry kept its URI action; the moved section kept its GoTo action.
    const entries: PDFDict[] = [];
    for (let cur = root.get(N("First")); cur; ) {
      const d = ctx.lookup(cur, PDFDict);
      entries.push(d);
      expect(d.get(N("Parent"))).toBe(doc.catalog.get(N("Outlines")));
      cur = d.get(N("Next"));
    }
    expect(entries).toHaveLength(4);
    expect(ctx.lookup(entries[3]!.get(N("A")), PDFDict).get(N("S"))).toBe(N("URI"));
    expect(entries[0]!.get(N("A"))).toBeDefined();
    // Retargeted entry: /Dest to page 1, and the previous linkage keys are consistent.
    const dest = ctx.lookup(entries[2]!.get(N("Dest")), PDFArray);
    expect(dest.get(0)).toBeInstanceOf(PDFRef);
    expect(entries[0]!.get(N("Prev"))).toBeUndefined();
    expect(entries[3]!.get(N("Next"))).toBeUndefined();
    expect(web.page).toBeNull();
  });

  it("creates /Outlines in a PDF that had none, and removes the count when emptied", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    const annotated = await AnnotatedPdf.load(await doc.save());
    const ol = annotated.outline!;
    expect(ol.initial).toEqual([]);
    const items = addBookmark([], { id: ol.newId(), title: "Here", page: 2, children: [], open: false });
    const out = await annotated.save([], items);
    expect(shape(await reread(out))).toEqual([["Here", 2]]);
    const out2 = await annotated.save([], []);
    expect(await reread(out2)).toEqual([]);
  });
});

describe("DocumentController: bookmarks", () => {
  async function boot(bytes: Uint8Array) {
    const pair = createMemoryTransportPair();
    const scheduler = new FakeScheduler();
    const controller = new DocumentController({
      transport: pair.web,
      openPdf: async () => fakePdfSource([{ width: 612, height: 792 }, { width: 612, height: 792 }, { width: 612, height: 792 }]),
      rasterize: async () => null,
      scheduler,
      loadAnnotations: async () => ({ bytes, annotated: await AnnotatedPdf.load(bytes), reason: null }),
    });
    controller.start();
    const written: Uint8Array[] = [];
    pair.native.onSend((m) => {
      if (m.type === "savePdf") {
        written.push(Uint8Array.from(atob(m.pdfBase64), (c) => c.charCodeAt(0)));
        queueMicrotask(() => pair.native.deliver({ type: "pdfSaveResult", requestId: m.requestId, ok: true, error: null }));
      }
    });
    pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "ios", storageMode: "sibling" });
    await tick();
    return { controller, scheduler, written };
  }

  it("adds a bookmark and saves it into the PDF with the annotations, keeping annotations' undo", async () => {
    const { controller, scheduler, written } = await boot(await pdfWithOutline());
    expect(controller.getState().outlineEditable).toBe(true);
    expect(controller.getState().outline).toHaveLength(3);
    controller.addTextMarkup(1, "highlight", [quadFromRect({ x: 72, y: 100, width: 100, height: 12 })]);
    const id = controller.addBookmark(3, "  Results  ")!;
    controller.renameBookmark(id, "Results!");
    expect(controller.getState().annot.canUndo).toBe(true);
    scheduler.advance(1000);
    await tick();
    expect(written).toHaveLength(1);
    const titles = flattenOutline(await reread(written[0]!)).map((f) => f.item.title);
    expect(titles).toContain("Results!");
    const annots = (await AnnotatedPdf.load(written[0]!)).initial;
    expect(annots.map((a: Annot) => a.kind)).toEqual(["highlight"]);
    controller.deleteBookmark(id);
    controller.renameBookmark(controller.getState().outline[0]!.id, "   "); // blank: ignored
    scheduler.advance(1000);
    await tick();
    expect(written).toHaveLength(2);
    expect(flattenOutline(await reread(written[1]!)).map((f) => f.item.title)).not.toContain("Results!");
  });

  it("is read-only (with no save) when pdf-lib cannot take the PDF", async () => {
    const pair = createMemoryTransportPair();
    const source = { ...fakePdfSource([{ width: 100, height: 100 }]), getOutline: async () => [{ id: "j1", title: "TOC", page: 1, children: [], open: false }] };
    const controller = new DocumentController({
      transport: pair.web,
      openPdf: async () => source,
      rasterize: async () => null,
      scheduler: new FakeScheduler(),
      loadAnnotations: async () => ({ bytes: new Uint8Array(), annotated: null, reason: "encrypted" }),
    });
    controller.start();
    pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "ios", storageMode: "sibling" });
    await tick();
    expect(controller.getState().outline.map((i) => i.title)).toEqual(["TOC"]);
    expect(controller.getState().outlineEditable).toBe(false);
    expect(controller.addBookmark(1)).toBeNull();
  });
});

describe("iPad without a Pencil (Update004)", () => {
  afterEach(() => resetStylusSeen());

  it("a finger uses the Annotate tool until a Pencil is seen; Markup and Reading are unchanged", () => {
    resetStylusSeen();
    expect(routePointer("touch", "ios", "annotate", stylusSeen())).toBe("fingerTool");
    expect(routePointer("touch", "ios", "markup", stylusSeen())).toBe("documentPan");
    expect(routePointer("touch", "ios", "reading", stylusSeen())).toBe("native");
    expect(routePointer("touch", "macos", "annotate", stylusSeen())).toBe("native");
    noteStylus("touch");
    expect(stylusSeen()).toBe(false);
    noteStylus("pen");
    expect(routePointer("touch", "ios", "annotate", stylusSeen())).toBe("documentPan");
    expect(routePointer("pen", "ios", "annotate", stylusSeen())).toBe("excalidraw");
  });

  it("two fingers scroll by the movement of their centroid", () => {
    const pan = new FingerPan();
    pan.start(1, 100, 100);
    expect(pan.moveCentroid(1, 110, 110)).toBeNull(); // one finger: not a two-finger scroll
    pan.start(2, 200, 100);
    expect(pan.moveCentroid(1, 110, 90)).toEqual({ dx: 0, dy: 10 });
    expect(pan.moveCentroid(2, 200, 80)).toEqual({ dx: 0, dy: 10 });
    expect(pan.moveCentroid(9, 0, 0)).toBeNull();
  });
});

describe("sidebar rows", () => {
  it("finds the text under a highlight", () => {
    const runs = [
      { str: "Hello brave new world", rect: { x: 100, y: 100, width: 210, height: 12 } },
      { str: "Second line here", rect: { x: 100, y: 116, width: 160, height: 12 } },
    ];
    expect(textUnderQuads(runs, [quadFromRect({ x: 160, y: 100, width: 100, height: 12 })])).toBe("brave new");
    expect(textUnderQuads(runs, [quadFromRect({ x: 100, y: 100, width: 50, height: 12 }), quadFromRect({ x: 100, y: 116, width: 60, height: 12 })])).toBe("Hello Second");
  });

  it("prefers a comment, then the marked text", () => {
    const a: Annot = { id: "1", page: 1, kind: "note", color: { r: 1, g: 1, b: 0 }, opacity: 1, rect: { x: 0, y: 0, width: 1, height: 1 }, contents: "  look\n here " };
    expect(annotSummary(a, "x")).toBe("look here");
    expect(annotSummary({ ...a, contents: "" }, "marked")).toBe("marked");
    expect(snippet("a".repeat(100), 10)).toHaveLength(10);
  });

  it("summarizes a page's Excalidraw markup", () => {
    const els = [
      element("a", { type: "freedraw" }),
      element("b", { type: "freedraw" }),
      element("c", { type: "text", text: "Note to self" }),
      element("d", { type: "rectangle", isDeleted: true }),
    ];
    expect(markupSummary(2, els)).toEqual({ page: 2, count: 3, kinds: "2 drawings, 1 text", text: "Note to self" });
    expect(markupSummary(3, [])).toBeNull();
  });
});
