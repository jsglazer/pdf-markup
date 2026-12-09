import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  type PDFFont,
  type PDFObject,
  type PDFPage,
} from "pdf-lib";
import {
  displayedToUserMatrix,
  displayedToUserSpace,
  normalizeRotation,
  userSpaceToDisplayed,
  type PageBox,
  type PageRotation,
  type Point,
  type Rect,
} from "../geometry/coords";
import {
  boundsOfPoints,
  boundsOfQuads,
  FREETEXT_LINE_HEIGHT,
  FREETEXT_PADDING,
  inkBounds,
  lineStrip,
  freeTextLines,
  type Annot,
  type AnnotKind,
  type Quad,
  type RGB,
} from "./model";
import { PdfOutline, type OutlineItem } from "./outline";

/**
 * Reads and writes native annotations with pdf-lib (Update002).
 *
 * One AnnotatedPdf per open document holds the parsed pdf-lib document. Every save applies the
 * difference between the model and what was last written (create / update / delete annotation objects,
 * regenerating each changed annotation's appearance stream so every viewer draws the same thing) and
 * serializes the whole file; the Swift shell writes those bytes over the original PDF.
 *
 * Display: PDF.js renders a copy with the supported annotations removed (`displayBytes`), and the app
 * draws those itself from the model, so an edit never needs a PDF.js re-render. Annotation types the
 * app does not handle (links, stamps, shapes, form fields…) stay in that copy and PDF.js draws them.
 */

const SUBTYPE_TO_KIND: Record<string, AnnotKind> = {
  Highlight: "highlight",
  Underline: "underline",
  StrikeOut: "strikeout",
  Text: "note",
  Ink: "ink",
  FreeText: "freetext",
};

const KIND_TO_SUBTYPE: Record<AnnotKind, string> = {
  highlight: "Highlight",
  underline: "Underline",
  strikeout: "StrikeOut",
  note: "Text",
  ink: "Ink",
  freetext: "FreeText",
};

/** Annotation flag bit 2 (Hidden): such annotations are never shown and are left untouched. */
const FLAG_HIDDEN = 2;
const FLAG_PRINT = 4;

const N = (s: string) => PDFName.of(s);

interface PageGeometry {
  page: PDFPage;
  box: PageBox;
  rotation: PageRotation;
}

interface Entry {
  dict: PDFDict;
  ref: PDFRef | null;
}

/** Everything needed to put a deleted annotation back exactly as it was (undo after an autosave). */
interface Removed {
  entry: Entry;
  applied: string;
  /** Array slots it was taken out of, in removal order. */
  slots: { annots: PDFArray; index: number; object: PDFObject }[];
  /** Indirect objects deleted with it: the annotation and its pop-up. */
  objects: { ref: PDFRef; object: PDFObject }[];
}

export class AnnotationsUnavailableError extends Error {
  override name = "AnnotationsUnavailableError";
}

export class AnnotatedPdf {
  /** Model as last written to (or read from) the pdf-lib document, by id → JSON. */
  private applied = new Map<string, string>();
  private readonly entries = new Map<string, Entry>();
  private readonly geometry: PageGeometry[];
  private readonly removed = new Map<string, Removed>();
  /** How many places refer to each indirect object; built the first time an appearance is released. */
  private uses: Map<PDFRef, number> | null = null;
  /** Appearance streams written by this session; each belongs to exactly one annotation. */
  private readonly own = new Set<PDFRef>();
  /** Appearance objects deleted from the file, for annotations that may come back (undo). */
  private readonly buried = new Map<PDFRef, PDFObject>();
  private font: PDFFont | null = null;
  private nextNew = 1;
  /** Saves (autosave and export) run one at a time: pdf-lib must not be mutated mid-serialization. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The PDF's outline (bookmarks); null when it could not be read, and bookmarks are then read-only. */
  readonly outline: PdfOutline | null;

  private constructor(
    private readonly doc: PDFDocument,
    /** The annotations found in the file, in page then paint order. */
    readonly initial: readonly Annot[],
    /** Bytes PDF.js should display: the file minus the annotations the app draws itself. */
    readonly displayBytes: Uint8Array,
    /** The file carries a digital signature that still matches its bytes; any save breaks it. */
    readonly signed: boolean,
  ) {
    this.geometry = doc.getPages().map(pageGeometry);
    let outline: PdfOutline | null = null;
    try {
      outline = new PdfOutline(doc);
    } catch {
      outline = null; // a malformed or oversized outline never stops annotations; it is then read-only
    }
    this.outline = outline;
  }

  /**
   * Parses `bytes` (not modified). Throws AnnotationsUnavailableError for encrypted PDFs, whose
   * annotations pdf-lib cannot write.
   */
  static async load(bytes: Uint8Array): Promise<AnnotatedPdf> {
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false });
    } catch (error) {
      const name = (error as Error).name ?? "";
      if (name === "EncryptedPDFError" || /encrypt/i.test((error as Error).message)) {
        throw new AnnotationsUnavailableError("This PDF is encrypted, so annotations can't be saved into it.");
      }
      throw new AnnotationsUnavailableError(`pdf-lib could not parse this PDF: ${(error as Error).message}`);
    }
    const signed = hasIntactSignature(doc, bytes);
    const pages = doc.getPages();
    const geometry = pages.map(pageGeometry);
    const found: { annot: Annot; entry: Entry }[] = [];
    pages.forEach((page, i) => {
      const annots = page.node.Annots();
      if (!annots) return;
      for (let k = 0; k < annots.size(); k++) {
        const raw = annots.get(k);
        const ref = raw instanceof PDFRef ? raw : null;
        const dict = doc.context.lookupMaybe(raw, PDFDict);
        if (!dict) continue;
        const annot = readAnnotation(dict, i + 1, geometry[i]!, ref, k);
        if (annot) found.push({ annot, entry: { dict, ref } });
      }
    });

    let displayBytes = bytes;
    if (found.length > 0) {
      // Strip the app-drawn annotations for display, serialize, then restore the arrays exactly.
      const restore: [PDFPage, PDFArray][] = [];
      const drawn = new Set(found.map((f) => f.entry.dict));
      for (const page of pages) {
        const annots = page.node.Annots();
        if (!annots) continue;
        const kept = doc.context.obj([]) as PDFArray;
        for (const o of annots.asArray()) {
          const d = doc.context.lookupMaybe(o, PDFDict);
          if (!d || !drawn.has(d)) kept.push(o);
        }
        restore.push([page, annots]);
        page.node.set(N("Annots"), kept);
      }
      displayBytes = await doc.save({ useObjectStreams: false });
      for (const [page, annots] of restore) page.node.set(N("Annots"), annots);
    }

    const result = new AnnotatedPdf(doc, found.map((f) => f.annot), displayBytes, signed);
    for (const { annot, entry } of found) {
      result.entries.set(annot.id, entry);
      result.applied.set(annot.id, JSON.stringify(annot));
    }
    return result;
  }

  get pageCount(): number {
    return this.geometry.length;
  }

  newId(): string {
    return `n${this.nextNew++}`;
  }

  /** Width of `text` in Helvetica at `size` points (the font free text is written with). */
  measure = (text: string, size: number): number => {
    try {
      return this.helvetica().widthOfTextAtSize(encodable(this.helvetica(), text), size);
    } catch {
      return text.length * size * 0.55;
    }
  };

  /**
   * Brings the pdf-lib document in line with `annots` and returns the serialized file. Only annotations
   * that changed since the last call are touched; everything else in the file is carried over as is.
   */
  save(annots: readonly Annot[], outline?: readonly OutlineItem[]): Promise<Uint8Array> {
    const run = this.queue.then(() => {
      if (outline && this.outline) this.outline.apply(outline);
      return this.applyAndSerialize(annots);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async applyAndSerialize(annots: readonly Annot[]): Promise<Uint8Array> {
    const next = new Map(annots.map((a) => [a.id, a]));
    for (const id of [...this.applied.keys()]) {
      if (!next.has(id)) this.remove(id);
    }
    for (const a of annots) {
      if (!this.entries.has(a.id)) this.restore(a.id);
      const json = JSON.stringify(a);
      if (this.applied.get(a.id) === json) continue;
      if (this.entries.has(a.id)) this.update(a);
      else this.create(a);
      this.applied.set(a.id, json);
    }
    return this.doc.save();
  }

  // ---- writing --------------------------------------------------------------------------------------

  private create(a: Annot): void {
    const geo = this.geometry[a.page - 1];
    if (!geo) return;
    const now = pdfDate(new Date());
    const dict = this.doc.context.obj({
      Type: "Annot",
      Subtype: KIND_TO_SUBTYPE[a.kind],
      P: geo.page.ref,
      F: FLAG_PRINT,
      NM: PDFString.of(`pdf-markup-${Date.now().toString(36)}-${a.id}`),
      CreationDate: PDFString.of(now),
    });
    const ref = this.doc.context.register(dict);
    let annots = geo.page.node.Annots();
    if (!annots) {
      annots = this.doc.context.obj([]) as PDFArray;
      geo.page.node.set(N("Annots"), annots);
    }
    annots.push(ref);
    this.entries.set(a.id, { dict, ref });
    this.write(dict, a, geo);
  }

  private update(a: Annot): void {
    const entry = this.entries.get(a.id);
    const geo = this.geometry[a.page - 1];
    if (!entry || !geo) return;
    // Rich-text bodies (/RC) would win over /Contents in some viewers; the plain text is authoritative now.
    entry.dict.delete(N("RC"));
    this.write(entry.dict, a, geo);
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    const applied = this.applied.get(id);
    this.applied.delete(id);
    this.entries.delete(id);
    if (!entry || applied === undefined) return;
    const kept: Removed = { entry, applied, slots: [], objects: [] };
    const popup = entry.dict.get(N("Popup"));
    // The appearance goes too: it holds a text box's text, which must not stay in the file unseen.
    this.releaseAppearance(entry.dict, true);
    for (const geo of this.geometry) {
      const annots = geo.page.node.Annots();
      if (!annots) continue;
      for (let k = annots.size() - 1; k >= 0; k--) {
        const o = annots.get(k);
        if ((entry.ref && o === entry.ref) || o === entry.dict || (popup && o === popup)) {
          kept.slots.push({ annots, index: k, object: o });
          annots.remove(k);
        }
      }
    }
    for (const ref of [entry.ref, popup]) {
      const object = ref instanceof PDFRef ? this.doc.context.lookup(ref) : undefined;
      if (!(ref instanceof PDFRef) || !object) continue;
      kept.objects.push({ ref, object });
      this.doc.context.delete(ref);
    }
    this.removed.set(id, kept);
  }

  /** Undo of `remove`: the same objects return under the same references, with author, dates and replies. */
  private restore(id: string): void {
    const kept = this.removed.get(id);
    if (!kept) return;
    this.removed.delete(id);
    for (const { ref, object } of kept.objects) this.doc.context.assign(ref, object);
    this.reclaimAppearance(kept.entry.dict);
    for (const { annots, index, object } of [...kept.slots].reverse()) annots.insert(Math.min(index, annots.size()), object);
    this.entries.set(id, kept.entry);
    this.applied.set(id, kept.applied);
  }

  /**
   * Drops `dict`'s claim on its appearance objects and deletes the ones nothing else uses. Other
   * annotations may share a stream (one icon for every note). Call while `dict` still has its /AP.
   */
  private releaseAppearance(dict: PDFDict, mayReturn: boolean): void {
    const ap = dict.get(N("AP"));
    if (!ap) return;
    const ctx = this.doc.context;
    const uses = (this.uses ??= countReferences(this.doc));
    const visit = (o: PDFObject): void => {
      if (!(o instanceof PDFRef)) return appearanceChildren(o).forEach(visit);
      const target = ctx.lookup(o);
      if (!target) return;
      const left = (uses.get(o) ?? 1) - 1;
      uses.set(o, left);
      if (left > 0) return;
      if (mayReturn || !this.own.has(o)) this.buried.set(o, target);
      ctx.delete(o);
      appearanceChildren(target).forEach(visit);
    };
    visit(ap);
  }

  /** The exact reverse of `releaseAppearance`, for an annotation that comes back. */
  private reclaimAppearance(dict: PDFDict): void {
    const ap = dict.get(N("AP"));
    if (!ap) return;
    const ctx = this.doc.context;
    const uses = (this.uses ??= countReferences(this.doc));
    const visit = (o: PDFObject): void => {
      if (!(o instanceof PDFRef)) return appearanceChildren(o).forEach(visit);
      const buried = this.buried.get(o);
      if (!buried && !ctx.lookup(o)) return;
      uses.set(o, (uses.get(o) ?? 0) + 1);
      if (!buried) return;
      this.buried.delete(o);
      ctx.assign(o, buried);
      appearanceChildren(buried).forEach(visit);
    };
    visit(ap);
  }

  /** Writes geometry, colour, text and a fresh appearance stream into `dict`. */
  private write(dict: PDFDict, a: Annot, geo: PageGeometry): void {
    const ctx = this.doc.context;
    const toUser = (p: Point) => displayedToUserSpace(p, geo.box, geo.rotation);
    const userRect = rectToUser(a.rect, geo);
    dict.set(N("Rect"), ctx.obj(userRect.map(round)));
    dict.set(N("C"), ctx.obj([round(a.color.r), round(a.color.g), round(a.color.b)]));
    dict.set(N("CA"), PDFNumber.of(round(a.opacity)));
    dict.set(N("M"), PDFString.of(pdfDate(new Date())));
    if (a.contents) dict.set(N("Contents"), PDFHexString.fromText(a.contents));
    else dict.delete(N("Contents"));

    if (a.quads) {
      dict.set(N("QuadPoints"), ctx.obj(a.quads.flatMap((q) => q.flatMap((p) => { const u = toUser(p); return [round(u.x), round(u.y)]; }))));
    }
    if (a.kind === "ink" && a.paths) {
      dict.set(N("InkList"), ctx.obj(a.paths.map((path) => path.flatMap((p) => { const u = toUser(p); return [round(u.x), round(u.y)]; }))));
      dict.set(N("BS"), ctx.obj({ Type: "Border", W: a.strokeWidth ?? 1, S: "S" }));
    }
    if (a.kind === "note") {
      dict.set(N("Name"), N("Comment"));
      dict.set(N("Open"), ctx.obj(false));
    }
    if (a.kind === "freetext") {
      const size = a.fontSize ?? 14;
      dict.set(N("DA"), PDFString.of(`/Helv ${round(size)} Tf ${rgb(a.color)} rg`));
      dict.set(N("Q"), PDFNumber.of(0));
      dict.set(N("BS"), ctx.obj({ Type: "Border", W: 0 }));
      dict.delete(N("DS"));
      // FreeText /C is the background colour in PDF 1.7+; the text colour lives in /DA.
      dict.delete(N("C"));
    }

    const content = this.appearance(a, geo);
    const resources: Record<string, unknown> = {
      ExtGState: { GS0: { Type: "ExtGState", CA: round(a.opacity), ca: round(a.opacity), ...(a.kind === "highlight" ? { BM: "Multiply" } : {}) } },
    };
    if (a.kind === "freetext") resources.Font = { Helv: this.helvetica().ref };
    const stream = ctx.stream(content, {
      Type: "XObject",
      Subtype: "Form",
      FormType: 1,
      BBox: userRect.map(round),
      Resources: resources as never,
    });
    this.releaseAppearance(dict, false);
    const ref = ctx.register(stream);
    this.own.add(ref);
    this.uses?.set(ref, 1);
    dict.set(N("AP"), ctx.obj({ N: ref }));
  }

  /** Content stream drawn in displayed coordinates through one `cm` (so page rotation is handled once). */
  private appearance(a: Annot, geo: PageGeometry): string {
    const m = displayedToUserMatrix(geo.box, geo.rotation).map(round).join(" ");
    const ops: string[] = ["q", "/GS0 gs", `${m} cm`];
    const fill = `${rgb(a.color)} rg`;
    const poly = (pts: readonly Point[]) =>
      pts.map((p, i) => `${round(p.x)} ${round(p.y)} ${i === 0 ? "m" : "l"}`).join(" ") + " h";

    switch (a.kind) {
      case "highlight":
        ops.push(fill);
        for (const q of a.quads ?? []) ops.push(poly([q[0], q[1], q[3], q[2]]), "f");
        break;
      case "underline":
      case "strikeout":
        ops.push(fill);
        for (const q of a.quads ?? []) ops.push(poly(lineStrip(q, a.kind)), "f");
        break;
      case "ink":
        ops.push(`${rgb(a.color)} RG`, `${round(a.strokeWidth ?? 1)} w`, "1 J", "1 j");
        for (const path of a.paths ?? []) {
          if (path.length === 0) continue;
          const pts = path.length === 1 ? [path[0]!, { x: path[0]!.x + 0.01, y: path[0]!.y }] : path;
          ops.push(pts.map((p, i) => `${round(p.x)} ${round(p.y)} ${i === 0 ? "m" : "l"}`).join(" "), "S");
        }
        break;
      case "note":
        ops.push(...noteIconOps(a.rect, a.color));
        break;
      case "freetext": {
        const size = a.fontSize ?? 14;
        const font = this.helvetica();
        // Flip to y-up at the first baseline so the glyphs are upright on the displayed page.
        const x0 = a.rect.x + FREETEXT_PADDING;
        const y0 = a.rect.y + FREETEXT_PADDING + size * 0.82;
        ops.push(fill, `1 0 0 -1 ${round(x0)} ${round(y0)} cm`, "BT", `/Helv ${round(size)} Tf`);
        freeTextLines(a, this.measure).forEach((line, i) => {
          ops.push(i === 0 ? "0 0 Td" : `0 ${round(-size * FREETEXT_LINE_HEIGHT)} Td`);
          ops.push(`${font.encodeText(encodable(font, line)).toString()} Tj`);
        });
        ops.push("ET");
        break;
      }
    }
    ops.push("Q");
    return ops.join("\n");
  }

  private helvetica(): PDFFont {
    // embedFont is synchronous for the standard 14 fonts' metrics; the object is written on save.
    this.font ??= this.doc.embedStandardFont(StandardFonts.Helvetica);
    return this.font;
  }
}

/**
 * The objects that belong to an appearance: the state entries of an /AP (or of its /N, /R, /D), and the
 * forms nested in a stream, which hold the drawn text in some apps' annotations. Fonts are left alone.
 */
function appearanceChildren(o: PDFObject): PDFObject[] {
  if (o instanceof PDFDict) return o.values();
  if (!(o instanceof PDFStream)) return [];
  const resources = o.dict.get(N("Resources"));
  const xobjects = resources instanceof PDFDict ? resources.get(N("XObject")) : undefined;
  return xobjects instanceof PDFDict ? xobjects.values() : [];
}

/** How many times each indirect object is referred to, over the whole file. */
function countReferences(doc: PDFDocument): Map<PDFRef, number> {
  const uses = new Map<PDFRef, number>();
  const pending: PDFObject[] = doc.context.enumerateIndirectObjects().map(([, o]) => o);
  for (let o = pending.pop(); o; o = pending.pop()) {
    if (o instanceof PDFRef) uses.set(o, (uses.get(o) ?? 0) + 1);
    else if (o instanceof PDFArray) for (const child of o.asArray()) pending.push(child);
    else if (o instanceof PDFDict) for (const child of o.values()) pending.push(child);
    else if (o instanceof PDFStream) pending.push(o.dict);
  }
  return uses;
}

/**
 * True when the file has a digital signature whose /ByteRange still fits it: the gap between the two
 * signed ranges is exactly where the signature's `<hex>` value sits. After a full rewrite the offsets no
 * longer line up, so a file whose signature is already broken does not warn again.
 */
export function hasIntactSignature(doc: PDFDocument, bytes: Uint8Array): boolean {
  const LT = 0x3c;
  const GT = 0x3e;
  const fits = (dict: PDFDict): boolean => {
    const r = dict.has(N("Contents")) ? dict.get(N("ByteRange")) : undefined;
    const n = numbersOfArray(r instanceof PDFRef ? doc.context.lookupMaybe(r, PDFArray) : r instanceof PDFArray ? r : undefined, doc.context);
    if (n.length < 4) return false;
    const gapStart = n[0]! + n[1]!;
    const gapEnd = n[2]!;
    // Some signers leave the angle brackets inside the signed ranges.
    return (bytes[gapStart] === LT && bytes[gapEnd - 1] === GT) || (bytes[gapStart - 1] === LT && bytes[gapEnd] === GT);
  };
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFDict)) continue;
    if (fits(o)) return true;
    const value = o.get(N("V")); // a signature written directly inside its form field
    if (value instanceof PDFDict && fits(value)) return true;
  }
  return false;
}

// ---- reading ----------------------------------------------------------------------------------------

function pageGeometry(page: PDFPage): PageGeometry {
  const crop = page.getCropBox();
  return {
    page,
    box: { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
    rotation: normalizeRotation(page.getRotation().angle),
  };
}

function readAnnotation(dict: PDFDict, page: number, geo: PageGeometry, ref: PDFRef | null, index: number): Annot | null {
  const subtype = dict.lookupMaybe(N("Subtype"), PDFName)?.decodeText();
  const kind = subtype ? SUBTYPE_TO_KIND[subtype] : undefined;
  if (!kind) return null;
  const flags = numberOf(dict, "F") ?? 0;
  if (flags & FLAG_HIDDEN) return null;
  if (kind === "note" && dict.get(N("IRT"))) return null; // a reply in a comment thread, not an icon on the page

  const toDisplayed = (x: number, y: number) => userSpaceToDisplayed({ x, y }, geo.box, geo.rotation);
  const rectArr = numbersOf(dict, "Rect");
  if (!rectArr || rectArr.length < 4) return null;
  const [x1, y1, x2, y2] = rectArr as [number, number, number, number];
  const rect = boundsOfPoints([toDisplayed(x1, y1), toDisplayed(x2, y2)]);
  const contents = textOf(dict, "Contents");
  const id = ref ? `r${ref.objectNumber}_${ref.generationNumber}` : `d${page}_${index}`;
  const opacity = clamp01(numberOf(dict, "CA") ?? 1);

  const annot: Annot = { id, page, kind, color: colorOf(dict, kind), opacity, rect, contents };
  if (kind === "highlight" || kind === "underline" || kind === "strikeout") {
    const qp = numbersOf(dict, "QuadPoints");
    const quads: Quad[] = [];
    if (qp) {
      for (let i = 0; i + 7 < qp.length; i += 8) {
        quads.push([
          toDisplayed(qp[i]!, qp[i + 1]!),
          toDisplayed(qp[i + 2]!, qp[i + 3]!),
          toDisplayed(qp[i + 4]!, qp[i + 5]!),
          toDisplayed(qp[i + 6]!, qp[i + 7]!),
        ]);
      }
    }
    if (quads.length === 0) {
      quads.push([
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x, y: rect.y + rect.height },
        { x: rect.x + rect.width, y: rect.y + rect.height },
      ]);
    }
    annot.quads = quads;
    annot.rect = boundsOfQuads(quads);
  } else if (kind === "ink") {
    const list = dict.lookupMaybe(N("InkList"), PDFArray);
    const paths: Point[][] = [];
    if (list) {
      for (const o of list.asArray()) {
        const arr = numbersOfArray(dict.context.lookupMaybe(o, PDFArray), dict.context);
        const path: Point[] = [];
        for (let i = 0; i + 1 < arr.length; i += 2) path.push(toDisplayed(arr[i]!, arr[i + 1]!));
        if (path.length > 0) paths.push(path);
      }
    }
    if (paths.length === 0) return null;
    annot.paths = paths;
    annot.strokeWidth = borderWidth(dict) ?? 1;
    annot.rect = inkBounds(paths, annot.strokeWidth);
  } else if (kind === "freetext") {
    const da = textOf(dict, "DA");
    annot.fontSize = Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) || 12;
    annot.color = daColor(da) ?? { r: 0, g: 0, b: 0 };
  }
  return annot;
}

function numberOf(dict: PDFDict, key: string): number | undefined {
  return dict.lookupMaybe(N(key), PDFNumber)?.asNumber();
}

function numbersOfArray(arr: PDFArray | undefined, ctx: PDFDict["context"]): number[] {
  if (!arr) return [];
  const out: number[] = [];
  for (const o of arr.asArray()) {
    const n = ctx.lookupMaybe(o, PDFNumber);
    if (n) out.push(n.asNumber());
  }
  return out;
}

function numbersOf(dict: PDFDict, key: string): number[] | undefined {
  const arr = dict.lookupMaybe(N(key), PDFArray);
  return arr ? numbersOfArray(arr, dict.context) : undefined;
}

function textOf(dict: PDFDict, key: string): string {
  const v = dict.lookupMaybe(N(key), PDFString, PDFHexString);
  try {
    return v ? v.decodeText() : "";
  } catch {
    return "";
  }
}

function borderWidth(dict: PDFDict): number | undefined {
  const bs = dict.lookupMaybe(N("BS"), PDFDict);
  const w = bs ? numberOf(bs, "W") : undefined;
  if (w !== undefined) return w;
  const border = numbersOf(dict, "Border");
  return border && border.length >= 3 ? border[2] : undefined;
}

const DEFAULT_COLORS: Record<AnnotKind, RGB> = {
  highlight: { r: 1, g: 0.85, b: 0.1 },
  underline: { r: 0.9, g: 0.15, b: 0.15 },
  strikeout: { r: 0.9, g: 0.15, b: 0.15 },
  note: { r: 1, g: 0.85, b: 0.1 },
  ink: { r: 0, g: 0, b: 0 },
  freetext: { r: 0, g: 0, b: 0 },
};

function colorOf(dict: PDFDict, kind: AnnotKind): RGB {
  return componentsToRGB(numbersOf(dict, "C") ?? []) ?? DEFAULT_COLORS[kind];
}

export function componentsToRGB(c: readonly number[]): RGB | null {
  if (c.length === 1) return { r: c[0]!, g: c[0]!, b: c[0]! };
  if (c.length === 3) return { r: c[0]!, g: c[1]!, b: c[2]! };
  if (c.length === 4) {
    const [C, M, Y, K] = c as [number, number, number, number];
    return { r: (1 - C) * (1 - K), g: (1 - M) * (1 - K), b: (1 - Y) * (1 - K) };
  }
  return null;
}

/** Text colour from a /DA string (`… r g b rg`, `… g g`, or `… c m y k k`). */
export function daColor(da: string): RGB | null {
  const rgbM = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da);
  if (rgbM) return componentsToRGB([Number(rgbM[1]), Number(rgbM[2]), Number(rgbM[3])]);
  const cmykM = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+k\b/.exec(da);
  if (cmykM) return componentsToRGB([Number(cmykM[1]), Number(cmykM[2]), Number(cmykM[3]), Number(cmykM[4])]);
  const grayM = /([\d.]+)\s+g\b/.exec(da);
  if (grayM) return componentsToRGB([Number(grayM[1])]);
  return null;
}

// ---- small helpers ------------------------------------------------------------------------------

function rectToUser(r: Rect, geo: PageGeometry): [number, number, number, number] {
  const pts = [
    { x: r.x, y: r.y },
    { x: r.x + r.width, y: r.y },
    { x: r.x, y: r.y + r.height },
    { x: r.x + r.width, y: r.y + r.height },
  ].map((p) => displayedToUserSpace(p, geo.box, geo.rotation));
  const b = boundsOfPoints(pts);
  return [b.x, b.y, b.x + b.width, b.y + b.height];
}

function noteIconOps(r: Rect, c: RGB): string[] {
  const { x, y, width: w, height: h } = r;
  const ink = `${round(c.r * 0.45)} ${round(c.g * 0.45)} ${round(c.b * 0.45)}`;
  const lines: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const ly = y + (h * (i + 0.5)) / 5;
    lines.push(`${round(x + w * 0.22)} ${round(ly)} m ${round(x + w * 0.78)} ${round(ly)} l`);
  }
  return [
    `${rgb(c)} rg`,
    `${ink} RG`,
    "1 w",
    `${round(x + 0.5)} ${round(y + 0.5)} ${round(w - 1)} ${round(h - 1)} re B`,
    ...lines,
    "S",
  ];
}

function rgb(c: RGB): string {
  return `${round(c.r)} ${round(c.g)} ${round(c.b)}`;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** Replaces characters Helvetica (WinAnsi) cannot encode with '?'; /Contents keeps the real text. */
function encodable(font: PDFFont, text: string): string {
  const set = new Set(font.getCharacterSet());
  return [...text].map((ch) => (set.has(ch.codePointAt(0)!) ? ch : "?")).join("");
}

/** D:YYYYMMDDHHmmSSZ (UTC). */
export function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

