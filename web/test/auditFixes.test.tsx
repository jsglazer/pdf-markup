import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, type PDFRef } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { Annot } from "../src/annotations/model";
import { addBookmark } from "../src/annotations/outline";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { DocumentController } from "../src/controller/documentController";
import { FakeScheduler, fakePdfSource } from "./fixtures/fakes";

/** Fixes for the 2026-12-08 audit. */
const N = (s: string) => PDFName.of(s);
const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");

/** Three sticky notes by another author that share one appearance stream, as some apps write them. */
async function notesSharingAnIcon(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const ctx = doc.context;
  const inner = ctx.register(ctx.stream("0 0 5 5 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 5, 5] }));
  const icon = ctx.register(ctx.stream("0 0 20 20 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 20, 20], Resources: { XObject: { Inner: inner } } }));
  const note = (x: number, text: string) =>
    ctx.register(ctx.obj({ Type: "Annot", Subtype: "Text", Rect: [x, 700, x + 20, 720], Contents: PDFString.of(text), T: PDFString.of("Reviewer 2"), C: [1, 1, 0], AP: { N: icon } }));
  page.node.set(N("Annots"), ctx.obj([note(50, "one"), note(100, "two"), note(150, "three")]));
  return doc.save();
}

/** The appearance exists, and so does the form nested in the shared icon. */
function isDrawn(doc: PDFDocument, annot: PDFDict): boolean {
  const stream = doc.context.lookup(annot.lookup(N("AP"), PDFDict).get(N("N")));
  if (!(stream instanceof PDFRawStream)) return false;
  const nested = stream.dict.lookupMaybe(N("Resources"), PDFDict)?.lookupMaybe(N("XObject"), PDFDict);
  return !nested || doc.context.lookup(nested.get(N("Inner"))) !== undefined;
}

async function describeNotes(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages()[0]!.node.Annots()!.asArray().map((o) => {
    const d = doc.context.lookup(o, PDFDict);
    return {
      text: d.lookupMaybe(N("Contents"), PDFString, PDFHexString)?.decodeText(),
      author: d.lookupMaybe(N("T"), PDFString)?.decodeText() ?? null,
      drawn: isDrawn(doc, d),
    };
  });
}

/** A PDF with a signature dictionary whose /ByteRange really brackets its /Contents. */
async function signedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([600, 800]);
  const ctx = doc.context;
  const sig = ctx.register(ctx.obj({ Type: "Sig", Filter: "Adobe.PPKLite", ByteRange: [0, 1000001, 1000002, 1000003], Contents: PDFString.of("PLACEHOLDER") }));
  doc.catalog.set(N("AcroForm"), ctx.obj({ Fields: [ctx.register(ctx.obj({ FT: "Sig", T: PDFString.of("Signature1"), V: sig }))], SigFlags: 3 }));
  let text = latin1(await doc.save({ useObjectStreams: false })).replace("(PLACEHOLDER)", "<00112233445>");
  const start = text.indexOf("<00112233445>");
  const end = start + "<00112233445>".length;
  const pad = (n: number) => String(n).padStart(7, "0");
  text = text.replace("1000001", pad(start)).replace("1000002", pad(end)).replace("1000003", pad(text.length - end));
  return new Uint8Array(Buffer.from(text, "latin1"));
}

describe("annotations that share an appearance", () => {
  it("editing or deleting one never removes the others' icon", async () => {
    const pdf = await AnnotatedPdf.load(await notesSharingAnIcon());
    const [one, two, three] = pdf.initial as [Annot, Annot, Annot];
    const red = { ...one, color: { r: 1, g: 0, b: 0 } };
    expect((await describeNotes(await pdf.save([red, two, three]))).map((n) => n.drawn)).toEqual([true, true, true]);
    expect((await describeNotes(await pdf.save([red, three]))).map((n) => n.drawn)).toEqual([true, true]);
    expect((await describeNotes(await pdf.save([red, two, three]))).map((n) => n.drawn)).toEqual([true, true, true]);
  });

  it("survives deleting one by one and undoing in any order, then editing", async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const pdf = await AnnotatedPdf.load(await notesSharingAnIcon());
      const all = pdf.initial;
      await pdf.save(all.slice(1));
      await pdf.save(all.slice(2));
      await pdf.save([]);
      const back: Annot[] = [];
      for (const i of order) {
        back.push(all[i]!);
        expect((await describeNotes(await pdf.save(back))).every((n) => n.drawn)).toBe(true);
      }
      const edited = back.map((a, i) => (i === 2 ? { ...a, color: { r: 1, g: 0, b: 0 } } : a));
      expect((await describeNotes(await pdf.save(edited))).map((n) => n.drawn)).toEqual([true, true, true]);
    }
  });
});

describe("undoing a delete after an autosave", () => {
  it("brings back the original annotation: author, order and reference", async () => {
    const bytes = await notesSharingAnIcon();
    const refs = async (b: Uint8Array) => (await PDFDocument.load(b)).getPages()[0]!.node.Annots()!.asArray().map((r) => (r as PDFRef).toString());
    const pdf = await AnnotatedPdf.load(bytes);
    await pdf.save(pdf.initial.slice(1));
    const back = await pdf.save(pdf.initial);
    expect(await describeNotes(back)).toEqual(await describeNotes(bytes));
    expect(await refs(back)).toEqual(await refs(bytes));
  });
});

describe("deleted text boxes", () => {
  it("leave no appearance stream behind, in this session or the next", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const pdf = await AnnotatedPdf.load(await doc.save());
    const box: Annot = { id: pdf.newId(), page: 1, kind: "freetext", color: { r: 0, g: 0, b: 0 }, opacity: 1, rect: { x: 10, y: 10, width: 200, height: 30 }, contents: "SECRET", fontSize: 14 };
    const hex = Buffer.from("SECRET").toString("hex").toUpperCase();
    const holds = async (b: Uint8Array) => {
      const out = await PDFDocument.load(b);
      return out.context.enumerateIndirectObjects().some(([, o]) => o instanceof PDFRawStream && latin1(o.contents).includes(hex));
    };
    const saved = await pdf.save([box]);
    expect(await holds(saved)).toBe(true);
    expect(await holds(await pdf.save([]))).toBe(false);
    expect(await holds(await (await AnnotatedPdf.load(saved)).save([]))).toBe(false);
  });
});

describe("outlines over the size limit", () => {
  it("are read-only instead of being cut off", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const root = ctx.obj({ Type: "Outlines" });
    const rootRef = ctx.register(root);
    const items = Array.from({ length: 10001 }, (_, i) => {
      const dict = ctx.obj({ Title: PDFString.of(`e${i}`), Parent: rootRef, Dest: [page.ref, "Fit"] });
      return { dict, ref: ctx.register(dict) };
    });
    items.forEach((it, i) => items[i + 1] && it.dict.set(N("Next"), items[i + 1]!.ref));
    root.set(N("First"), items[0]!.ref);
    doc.catalog.set(N("Outlines"), rootRef);
    expect((await AnnotatedPdf.load(await doc.save())).outline).toBeNull();
    items[9999]!.dict.delete(N("Next"));
    const ok = await AnnotatedPdf.load(await doc.save());
    expect(ok.outline?.initial).toHaveLength(10000);
    expect(addBookmark(ok.outline!.initial, { id: "b1", title: "x", page: 1, children: [], open: false })).toHaveLength(10001);
  });
});

describe("signed PDFs", () => {
  async function open(bytes: Uint8Array) {
    const { web, native } = createMemoryTransportPair();
    const controller = new DocumentController({
      transport: web,
      scheduler: new FakeScheduler(),
      openPdf: async () => fakePdfSource([{ width: 600, height: 800 }]),
      rasterize: async () => null,
      loadAnnotations: async () => ({ bytes, annotated: await AnnotatedPdf.load(bytes), reason: null }),
    });
    controller.start();
    native.deliver({ type: "openDocument", pdfURL: "x", fileName: "x.pdf", sha256: "s", sidecarJSON: null, platform: "macos", storageMode: "sibling" });
    for (let i = 0; i < 100 && controller.getState().phase !== "ready"; i++) await new Promise((r) => setTimeout(r, 10));
    return controller;
  }

  it("are detected, and no longer once a save has broken the signature", async () => {
    const pdf = await AnnotatedPdf.load(await signedPdf());
    expect(pdf.signed).toBe(true);
    expect((await AnnotatedPdf.load(await pdf.save([]))).signed).toBe(false);
    const plain = await PDFDocument.create();
    plain.addPage();
    expect((await AnnotatedPdf.load(await plain.save())).signed).toBe(false);
  });

  it("can't be annotated or bookmarked until the user says so", async () => {
    const c = await open(await signedPdf());
    expect(c.getState().annot).toMatchObject({ signed: true, available: false });
    c.setMode("annotate", null);
    expect(c.getState().mode).toBe("reading");
    expect(c.addBookmark(1)).toBeNull();
    c.annotateSigned();
    expect(c.getState().annot).toMatchObject({ signed: false, available: true, unavailableReason: null });
    expect(c.addBookmark(1)).not.toBeNull();
    c.setMode("annotate", null);
    expect(c.getState().mode).toBe("annotate");
  });
});
