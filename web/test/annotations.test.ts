import { degrees, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { AnnotationStore } from "../src/annotations/annotationStore";
import { boundsOfQuads, hitTest, lineStrip, mergeLineRects, quadFromRect, type Annot } from "../src/annotations/model";
import { AnnotatedPdf, AnnotationsUnavailableError, daColor } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { DocumentController } from "../src/controller/documentController";
import { displayedToUserSpace, userSpaceToDisplayed, type PageBox, type PageRotation } from "../src/geometry/coords";
import { FakeScheduler, fakePdfSource } from "./fixtures/fakes";

async function makePdf(opts: { rotateSecond?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const p2 = doc.addPage([960, 540]);
  if (opts.rotateSecond) p2.setRotation(degrees(90));
  return doc.save();
}

const yellow = { r: 1, g: 0.85, b: 0.1 };
const red = { r: 0.9, g: 0.15, b: 0.15 };

function highlight(id: string, page: number, x: number, y: number): Annot {
  const quads = [quadFromRect({ x, y, width: 120, height: 14 })];
  return { id, page, kind: "highlight", color: yellow, opacity: 1, rect: boundsOfQuads(quads), quads, contents: "" };
}

const close = (a: number, b: number) => Math.abs(a - b) < 0.01;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("coords: user space ↔ displayed", () => {
  it("round-trips at every rotation", () => {
    const box: PageBox = { x: 10, y: 20, width: 600, height: 800 };
    for (const rot of [0, 90, 180, 270] as PageRotation[]) {
      const p = { x: 123.5, y: 45.25 };
      const back = userSpaceToDisplayed(displayedToUserSpace(p, box, rot), box, rot);
      expect(close(back.x, p.x) && close(back.y, p.y)).toBe(true);
    }
  });
});

describe("AnnotatedPdf (pdf-lib)", () => {
  it("opens a PDF without annotations and displays the original bytes", async () => {
    const bytes = await makePdf();
    const ap = await AnnotatedPdf.load(bytes);
    expect(ap.initial).toEqual([]);
    expect(ap.displayBytes).toBe(bytes);
    expect(ap.pageCount).toBe(2);
  });

  it("writes every kind and reads it back, on a rotated page too", async () => {
    const ap = await AnnotatedPdf.load(await makePdf({ rotateSecond: true }));
    const annots: Annot[] = [
      highlight(ap.newId(), 1, 72, 100),
      { ...highlight(ap.newId(), 2, 50, 60), kind: "underline", color: red },
      { ...highlight(ap.newId(), 1, 72, 200), kind: "strikeout", color: red, contents: "struck" },
      {
        id: ap.newId(),
        page: 1,
        kind: "ink",
        color: red,
        opacity: 1,
        rect: { x: 9, y: 9, width: 52, height: 52 },
        paths: [[{ x: 10, y: 10 }, { x: 60, y: 60 }]],
        strokeWidth: 2,
        contents: "",
      },
      { id: ap.newId(), page: 1, kind: "note", color: yellow, opacity: 1, rect: { x: 300, y: 300, width: 20, height: 20 }, contents: "Ask about this — café" },
      { id: ap.newId(), page: 2, kind: "freetext", color: red, opacity: 1, rect: { x: 100, y: 100, width: 80, height: 40 }, contents: "Hello\nworld", fontSize: 14 },
    ];
    const saved = await ap.save(annots);

    const back = await AnnotatedPdf.load(saved);
    expect(back.initial.map((a) => a.kind)).toEqual(["highlight", "strikeout", "ink", "note", "underline", "freetext"]);
    const byKind = Object.fromEntries(back.initial.map((a) => [a.kind, a]));
    for (const kind of ["highlight", "underline", "strikeout"]) {
      const orig = annots.find((a) => a.kind === kind)!;
      const got = byKind[kind]!;
      orig.quads![0]!.forEach((p, i) => {
        expect(close(got.quads![0]![i]!.x, p.x) && close(got.quads![0]![i]!.y, p.y)).toBe(true);
      });
    }
    expect(byKind.ink!.paths![0]).toEqual([{ x: 10, y: 10 }, { x: 60, y: 60 }]);
    expect(byKind.ink!.strokeWidth).toBe(2);
    expect(byKind.note!.contents).toBe("Ask about this — café");
    expect(byKind.strikeout!.contents).toBe("struck");
    expect(byKind.freetext!.contents).toBe("Hello\nworld");
    expect(byKind.freetext!.fontSize).toBe(14);
    expect(byKind.freetext!.color).toEqual(red);
    expect(byKind.underline!.color).toEqual(red);

    // Every annotation carries an appearance stream, so other viewers draw it.
    const doc = await PDFDocument.load(saved);
    for (const page of doc.getPages()) {
      for (const ref of page.node.Annots()?.asArray() ?? []) {
        const d = doc.context.lookup(ref, PDFDict);
        expect(d.lookup(PDFName.of("AP"), PDFDict).get(PDFName.of("N"))).toBeDefined();
      }
    }

    // The display copy has them stripped (PDF.js must not draw them a second time).
    const display = await PDFDocument.load(back.displayBytes);
    for (const page of display.getPages()) expect(page.node.Annots()?.size() ?? 0).toBe(0);
  });

  it("updates and deletes annotations made by another app, leaving other types alone", async () => {
    const doc = await PDFDocument.load(await makePdf());
    const page = doc.getPage(0);
    const ctx = doc.context;
    const popup = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Popup", Rect: [0, 0, 10, 10] }));
    const foreign = ctx.register(
      ctx.obj({
        Type: "Annot",
        Subtype: "Highlight",
        Rect: [72, 600, 200, 614],
        QuadPoints: [72, 614, 200, 614, 72, 600, 200, 600],
        C: [0, 0, 1, 0], // CMYK yellow
        Contents: PDFHexString.fromText("from Preview"),
        RC: PDFString.of("<body>rich</body>"),
        Popup: popup,
      }),
    );
    const link = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [10, 10, 50, 50] }));
    const hidden = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Highlight", F: 2, Rect: [0, 0, 5, 5] }));
    page.node.set(PDFName.of("Annots"), ctx.obj([foreign, popup, link, hidden]));
    const bytes = await doc.save();

    const ap = await AnnotatedPdf.load(bytes);
    expect(ap.initial).toHaveLength(1);
    const h = ap.initial[0]!;
    expect(h.id).toBe(`r${foreign.objectNumber}_${foreign.generationNumber}`);
    expect(h.color).toEqual({ r: 1, g: 1, b: 0 });
    expect(h.contents).toBe("from Preview");
    expect(h.quads![0]![0]).toEqual({ x: 72, y: 792 - 614 });

    // Display keeps the link (and the popup / hidden one), drops the highlight.
    const display = await PDFDocument.load(ap.displayBytes);
    const kept = display
      .getPage(0)
      .node.Annots()!
      .asArray()
      .map((r) => display.context.lookup(r, PDFDict).lookup(PDFName.of("Subtype"), PDFName).decodeText());
    expect(kept.sort()).toEqual(["Highlight", "Link", "Popup"]);

    // Recolour: the rich text goes (it would override), the object keeps its number.
    const recoloured = await ap.save([{ ...h, color: red }]);
    const re = await PDFDocument.load(recoloured);
    expect(re.context.lookup(foreign, PDFDict).get(PDFName.of("RC"))).toBeUndefined();
    expect((await AnnotatedPdf.load(recoloured)).initial[0]!.color).toEqual(red);

    // Delete: the highlight and its popup leave /Annots; the link and the hidden one stay.
    const deleted = await PDFDocument.load(await ap.save([]));
    const left = deleted.getPage(0).node.Annots()!.asArray().map(String);
    expect(left).toEqual([String(link), String(hidden)]);
  });

  it("refuses encrypted PDFs with a clear reason", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.context.trailerInfo.Encrypt = doc.context.obj({ Filter: "Standard", V: 1, R: 2 });
    const bytes = await doc.save();
    await expect(AnnotatedPdf.load(bytes)).rejects.toBeInstanceOf(AnnotationsUnavailableError);
  });

  it("measures Helvetica and keeps text it cannot draw in /Contents", async () => {
    const ap = await AnnotatedPdf.load(await makePdf());
    expect(ap.measure("Hello", 10)).toBeGreaterThan(20);
    const saved = await ap.save([
      { id: ap.newId(), page: 1, kind: "freetext", color: red, opacity: 1, rect: { x: 10, y: 10, width: 50, height: 20 }, contents: "π ≈ 3.14", fontSize: 12 },
    ]);
    expect((await AnnotatedPdf.load(saved)).initial[0]!.contents).toBe("π ≈ 3.14");
  });
});

describe("annotation model helpers", () => {
  it("merges a selection's client rects into one rect per line", () => {
    const lines = mergeLineRects([
      { x: 10, y: 100, width: 30, height: 12 },
      { x: 42, y: 101, width: 40, height: 11 },
      { x: 10, y: 120, width: 50, height: 12 },
      { x: 0, y: 0, width: 0, height: 10 },
    ]);
    expect(lines).toEqual([
      { x: 10, y: 100, width: 72, height: 12 },
      { x: 10, y: 120, width: 50, height: 12 },
    ]);
  });

  it("draws underline at the bottom and strike-out through the middle", () => {
    const q = quadFromRect({ x: 0, y: 0, width: 100, height: 20 });
    const under = lineStrip(q, "underline");
    const strike = lineStrip(q, "strikeout");
    expect(Math.max(...under.map((p) => p.y))).toBeLessThanOrEqual(20);
    expect(Math.min(...under.map((p) => p.y))).toBeGreaterThan(15);
    expect(Math.min(...strike.map((p) => p.y))).toBeGreaterThan(8);
    expect(Math.max(...strike.map((p) => p.y))).toBeLessThan(12);
  });

  it("hit-tests the topmost annotation, ink by distance to its stroke", () => {
    const a = highlight("a", 1, 0, 0);
    const ink: Annot = {
      id: "b",
      page: 1,
      kind: "ink",
      color: red,
      opacity: 1,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      paths: [[{ x: 0, y: 0 }, { x: 100, y: 100 }]],
      strokeWidth: 2,
      contents: "",
    };
    expect(hitTest([a, ink], { x: 5, y: 5 }, 3)?.id).toBe("b");
    expect(hitTest([a, ink], { x: 60, y: 7 }, 3)?.id).toBe("a");
    expect(hitTest([a, ink], { x: 90, y: 40 }, 3)).toBeNull();
  });

  it("reads text colours from /DA", () => {
    expect(daColor("/Helv 12 Tf 1 0 0 rg")).toEqual({ r: 1, g: 0, b: 0 });
    expect(daColor("0.5 g /Helv 12 Tf")).toEqual({ r: 0.5, g: 0.5, b: 0.5 });
    expect(daColor("/Helv 12 Tf")).toBeNull();
  });
});

describe("AnnotationStore", () => {
  it("debounces saves, undoes and redoes", async () => {
    const scheduler = new FakeScheduler();
    const saves: number[] = [];
    const store = new AnnotationStore([], async (a) => (saves.push(a.length), true), scheduler, () => undefined);
    store.add(highlight("n1", 1, 0, 0));
    store.add(highlight("n2", 1, 0, 30));
    expect(saves).toEqual([]);
    scheduler.advance(1000);
    await tick(0);
    expect(saves).toEqual([2]);
    expect(store.isDirty).toBe(false);
    expect(store.undo()).toBe(true);
    expect(store.all.map((a) => a.id)).toEqual(["n1"]);
    expect(store.redo()).toBe(true);
    expect(store.all.map((a) => a.id)).toEqual(["n1", "n2"]);
    await store.flush("close");
    expect(saves).toEqual([2, 2]);
  });

  it("stays dirty when a save fails", async () => {
    const store = new AnnotationStore([], async () => false, new FakeScheduler(), () => undefined);
    store.add(highlight("n1", 1, 0, 0));
    expect(await store.flush("manual")).toBe(false);
    expect(store.isDirty).toBe(true);
    expect(store.failed).toBe(true);
  });
});

describe("DocumentController: annotate mode", () => {
  async function boot(bytes: Uint8Array) {
    const pair = createMemoryTransportPair();
    const scheduler = new FakeScheduler();
    const controller = new DocumentController({
      transport: pair.web,
      openPdf: async () => fakePdfSource([{ width: 612, height: 792 }, { width: 960, height: 540 }]),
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
    pair.native.deliver({
      type: "openDocument",
      pdfURL: "pdfmarkup://app/__document__/t.pdf",
      fileName: "deck.pdf",
      sha256: "abc",
      sidecarJSON: null,
      platform: "macos",
      storageMode: "sibling",
    });
    await tick();
    return { pair, controller, scheduler, written };
  }

  it("enters annotate mode, adds markup and writes it into the PDF", async () => {
    const { controller, scheduler, written } = await boot(await makePdf());
    expect(controller.getState().annot.available).toBe(true);
    controller.setMode("annotate", 1);
    expect(controller.getState().mode).toBe("annotate");
    controller.addTextMarkup(1, "highlight", [quadFromRect({ x: 72, y: 100, width: 100, height: 12 })]);
    controller.addInkStroke(1, [{ x: 1, y: 1 }, { x: 20, y: 20 }]);
    controller.addInkStroke(1, [{ x: 30, y: 30 }, { x: 40, y: 40 }]); // joins the same ink annotation
    expect(controller.annotationsFor(1)).toHaveLength(2);
    controller.beginAnnotText("note", 1, { x: 300, y: 300 });
    controller.commitAnnotText("A note");
    expect(controller.getState().annot.selectedId).not.toBeNull();
    scheduler.advance(1000);
    await tick();
    expect(written).toHaveLength(1);
    const back = await AnnotatedPdf.load(written[0]!);
    expect(back.initial.map((a) => a.kind).sort()).toEqual(["highlight", "ink", "note"]);
    expect(back.initial.find((a) => a.kind === "ink")!.paths).toHaveLength(2);

    // Delete via selection, flush on mode exit.
    controller.deleteSelectedAnnot();
    controller.setMode("reading", null);
    await tick();
    expect(written).toHaveLength(2);
    expect((await AnnotatedPdf.load(written[1]!)).initial).toHaveLength(2);
  });

  it("recolours the selected annotation through the colour swatches, with undo", async () => {
    const { controller } = await boot(await makePdf());
    controller.setMode("annotate", 1);
    controller.addTextMarkup(1, "underline", [quadFromRect({ x: 0, y: 0, width: 10, height: 10 })]);
    const id = controller.annotationsFor(1)[0]!.id;
    controller.setAnnotTool("select");
    controller.selectAnnot(id);
    controller.setAnnotColor({ r: 0, g: 0, b: 0 });
    expect(controller.annotation(id)!.color).toEqual({ r: 0, g: 0, b: 0 });
    controller.undoAnnot();
    expect(controller.annotation(id)!.color).toEqual(red);
  });

  it("keeps annotate mode off, with the reason, when the PDF cannot take annotations", async () => {
    const pair = createMemoryTransportPair();
    const controller = new DocumentController({
      transport: pair.web,
      openPdf: async () => fakePdfSource([{ width: 612, height: 792 }]),
      rasterize: async () => null,
      scheduler: new FakeScheduler(),
      loadAnnotations: async () => ({ bytes: new Uint8Array(), annotated: null, reason: "This PDF is encrypted" }),
    });
    controller.start();
    pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "ios", storageMode: "sibling" });
    await tick(10);
    expect(controller.getState().annot).toMatchObject({ available: false, unavailableReason: "This PDF is encrypted" });
    controller.setMode("annotate", 1);
    expect(controller.getState().mode).toBe("reading");
  });
});
