import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, type PDFContext, type PDFDocument, type PDFObject } from "pdf-lib";

/**
 * The PDF's outline (Update004): the standard /Outlines tree that Acrobat calls Bookmarks and Preview /
 * PDF Expert show as the table of contents. The app shows it as a tree (Outline) and as a flat, editable
 * list (Bookmarks); bookmarks added here are outline entries, so every other viewer sees them, and entries
 * made by other apps can be renamed, moved to another page or deleted here.
 *
 * `OutlineItem.id` is stable for the life of the open document: `o<n>` for entries read from the file,
 * `b<n>` for new ones. Entries read from the file keep their own dictionary when written back, so colour,
 * style flags and non-page actions (links to the web, to other files…) survive untouched.
 */
export interface OutlineItem {
  id: string;
  title: string;
  /** 1-based target page; null when the entry does not go to a page of this document (a URI, a missing named destination…). */
  page: number | null;
  children: OutlineItem[];
  /** Shown expanded in viewers that honour it (/Count > 0). */
  open: boolean;
}

const N = (s: string) => PDFName.of(s);
/** Guards against malformed (cyclic or absurdly deep) outlines. One over a limit is never written back, because the entries past it would be lost. */
const MAX_DEPTH = 32;
const MAX_ITEMS = 10000;

// ---- pure tree operations -----------------------------------------------------------------------------

/** Every entry, depth first (document order), with its depth. */
export function flattenOutline(items: readonly OutlineItem[], depth = 0, out: { item: OutlineItem; depth: number }[] = []): { item: OutlineItem; depth: number }[] {
  for (const item of items) {
    out.push({ item, depth });
    flattenOutline(item.children, depth + 1, out);
  }
  return out;
}

/** The entries that go to a page, sorted by page (document order within a page): the Bookmarks list. */
export function bookmarkList(items: readonly OutlineItem[]): OutlineItem[] {
  return flattenOutline(items)
    .map((f, i) => ({ item: f.item, i }))
    .filter((f) => f.item.page !== null)
    .sort((a, b) => a.item.page! - b.item.page! || a.i - b.i)
    .map((f) => f.item);
}

/** Inserts a top-level entry for `page`, after the last top-level entry whose page is ≤ `page`. */
export function addBookmark(items: readonly OutlineItem[], item: OutlineItem): OutlineItem[] {
  const page = item.page ?? Infinity;
  let at = 0;
  items.forEach((it, i) => {
    if (it.page !== null && it.page <= page) at = i + 1;
  });
  return [...items.slice(0, at), item, ...items.slice(at)];
}

/** Applies `fn` to the entry `id` (returning the same tree when it is absent). */
export function updateOutlineItem(items: readonly OutlineItem[], id: string, fn: (item: OutlineItem) => OutlineItem): OutlineItem[] {
  return items.map((it) => (it.id === id ? fn(it) : it.children.length ? { ...it, children: updateOutlineItem(it.children, id, fn) } : it));
}

/** Removes entry `id`; its children move up into its place, so deleting a chapter keeps its sections. */
export function removeOutlineItem(items: readonly OutlineItem[], id: string): OutlineItem[] {
  const out: OutlineItem[] = [];
  for (const it of items) {
    if (it.id === id) out.push(...it.children);
    else out.push(it.children.length ? { ...it, children: removeOutlineItem(it.children, id) } : it);
  }
  return out;
}

// ---- reading ------------------------------------------------------------------------------------------

interface Source {
  dict: PDFDict;
  ref: PDFRef | null;
  title: string;
  page: number | null;
}

/** Reads and writes one document's outline; owned by AnnotatedPdf, which serializes the file. */
export class PdfOutline {
  readonly initial: OutlineItem[];
  private readonly sources = new Map<string, Source>();
  private applied: string;
  private nextNew = 1;

  constructor(private readonly doc: PDFDocument) {
    const ctx = doc.context;
    const pageIndex = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageIndex.set(p.ref.toString(), i + 1));
    const resolver = new DestResolver(doc, pageIndex);
    const root = ctx.lookupMaybe(doc.catalog.get(N("Outlines")), PDFDict);
    const seen = new Set<PDFDict>();
    let counter = 0;
    const readLevel = (first: PDFObject | undefined, depth: number): OutlineItem[] => {
      const items: OutlineItem[] = [];
      let cur = first;
      while (cur) {
        const dict = ctx.lookupMaybe(cur, PDFDict);
        if (!dict || seen.has(dict)) break;
        if (counter >= MAX_ITEMS || depth > MAX_DEPTH) throw new Error("this outline is too large to edit");
        seen.add(dict);
        const id = `o${++counter}`;
        const title = textOf(dict.get(N("Title")), ctx) ?? "";
        const page = resolver.pageOf(dict);
        const count = ctx.lookupMaybe(dict.get(N("Count")), PDFNumber)?.asNumber() ?? 0;
        const children = readLevel(dict.get(N("First")), depth + 1);
        this.sources.set(id, { dict, ref: cur instanceof PDFRef ? cur : null, title, page });
        items.push({ id, title, page, children, open: count > 0 });
        cur = dict.get(N("Next"));
      }
      return items;
    };
    this.initial = root ? readLevel(root.get(N("First")), 0) : [];
    this.applied = JSON.stringify(this.initial);
  }

  newId(): string {
    return `b${this.nextNew++}`;
  }

  /**
   * Brings the file's /Outlines in line with `items`. Does nothing when the outline is unchanged since the
   * last call, so a file whose outline was never edited keeps its outline objects byte for byte.
   */
  apply(items: readonly OutlineItem[]): void {
    const json = JSON.stringify(items);
    if (json === this.applied) return;
    this.applied = json;
    const ctx = this.doc.context;
    const pages = this.doc.getPages();
    const used = new Set<string>();

    const root = ctx.lookupMaybe(this.doc.catalog.get(N("Outlines")), PDFDict) ?? ctx.obj({ Type: "Outlines" });
    const existingRef = this.doc.catalog.get(N("Outlines"));
    const rootRef = existingRef instanceof PDFRef && ctx.lookupMaybe(existingRef, PDFDict) === root ? existingRef : ctx.register(root);
    this.doc.catalog.set(N("Outlines"), rootRef);

    /** Writes one level; returns the number of visible descendants (for the parent's /Count). */
    const writeLevel = (level: readonly OutlineItem[], parent: PDFDict, parentRef: PDFRef): number => {
      const refs: { item: OutlineItem; dict: PDFDict; ref: PDFRef }[] = [];
      for (const item of level) {
        used.add(item.id);
        const src = this.sources.get(item.id);
        let dict: PDFDict;
        let ref: PDFRef;
        if (src) {
          dict = src.dict;
          ref = src.ref ?? ctx.register(dict);
          src.ref = ref;
        } else {
          dict = ctx.obj({});
          ref = ctx.register(dict);
          this.sources.set(item.id, { dict, ref, title: item.title, page: null });
        }
        const s = this.sources.get(item.id)!;
        if (!src || s.title !== item.title) {
          dict.set(N("Title"), PDFHexString.fromText(item.title));
          s.title = item.title;
        }
        if ((!src || s.page !== item.page) && item.page !== null) {
          const page = pages[item.page - 1];
          if (page) {
            dict.delete(N("A"));
            dict.set(N("Dest"), ctx.obj([page.ref, N("Fit")]));
            s.page = item.page;
          }
        }
        refs.push({ item, dict, ref });
      }
      let visible = 0;
      refs.forEach(({ item, dict }, i) => {
        dict.set(N("Parent"), parentRef);
        setOrDelete(dict, "Prev", refs[i - 1]?.ref);
        setOrDelete(dict, "Next", refs[i + 1]?.ref);
        if (item.children.length > 0) {
          const below = writeLevel(item.children, dict, refs[i]!.ref);
          dict.set(N("Count"), PDFNumber.of(item.open ? below : -item.children.length));
          visible += 1 + (item.open ? below : 0);
        } else {
          dict.delete(N("First"));
          dict.delete(N("Last"));
          dict.delete(N("Count"));
          visible += 1;
        }
      });
      setOrDelete(parent, "First", refs[0]?.ref);
      setOrDelete(parent, "Last", refs[refs.length - 1]?.ref);
      return visible;
    };

    const total = writeLevel(items, root, rootRef);
    if (total > 0) root.set(N("Count"), PDFNumber.of(total));
    else root.delete(N("Count"));
    // Entries deleted in the app: drop their objects (their children were moved up and are still used).
    for (const [id, src] of this.sources) {
      if (used.has(id)) continue;
      if (src.ref) ctx.delete(src.ref);
      this.sources.delete(id);
    }
  }
}

function setOrDelete(dict: PDFDict, key: string, value: PDFRef | undefined): void {
  if (value) dict.set(N(key), value);
  else dict.delete(N(key));
}

function textOf(obj: PDFObject | undefined, ctx: PDFContext): string | null {
  const o = obj instanceof PDFRef ? ctx.lookup(obj) : obj;
  if (o instanceof PDFString || o instanceof PDFHexString) {
    try {
      return o.decodeText().replace(/[\u0000-\u001f]+/g, " ").trim();
    } catch {
      return null;
    }
  }
  return null;
}

/** Resolves an outline entry's /Dest or /A (GoTo) to a 1-based page, through named destinations if needed. */
class DestResolver {
  private readonly ctx: PDFContext;
  private nameTree: PDFDict | undefined;
  private oldDests: PDFDict | undefined;

  constructor(doc: PDFDocument, private readonly pageIndex: Map<string, number>) {
    this.ctx = doc.context;
    const names = this.ctx.lookupMaybe(doc.catalog.get(N("Names")), PDFDict);
    this.nameTree = names ? this.ctx.lookupMaybe(names.get(N("Dests")), PDFDict) : undefined;
    this.oldDests = this.ctx.lookupMaybe(doc.catalog.get(N("Dests")), PDFDict);
  }

  pageOf(item: PDFDict): number | null {
    let dest = item.get(N("Dest"));
    if (!dest) {
      const action = this.ctx.lookupMaybe(item.get(N("A")), PDFDict);
      const s = action ? this.ctx.lookupMaybe(action.get(N("S")), PDFName) : undefined;
      if (!action || s?.asString() !== "/GoTo") return null;
      dest = action.get(N("D"));
    }
    return this.pageOfDest(dest, 0);
  }

  private pageOfDest(dest: PDFObject | undefined, depth: number): number | null {
    if (!dest || depth > 4) return null;
    const d = dest instanceof PDFRef ? this.ctx.lookup(dest) : dest;
    if (d instanceof PDFArray) {
      const target = d.get(0);
      if (target instanceof PDFRef) return this.pageIndex.get(target.toString()) ?? null;
      if (target instanceof PDFNumber) {
        const n = target.asNumber() + 1; // a page index (non-standard for local GoTo, but seen in the wild)
        return n >= 1 && n <= this.pageIndex.size ? n : null;
      }
      return null;
    }
    if (d instanceof PDFDict) return this.pageOfDest(d.get(N("D")), depth + 1);
    if (d instanceof PDFName) return this.pageOfDest(this.oldDests?.get(N(d.decodeText())), depth + 1);
    if (d instanceof PDFString || d instanceof PDFHexString) return this.pageOfDest(this.lookupName(d.decodeText()), depth + 1);
    return null;
  }

  /** Looks `name` up in the /Names /Dests name tree. */
  private lookupName(name: string): PDFObject | undefined {
    const visit = (node: PDFDict | undefined, depth: number): PDFObject | undefined => {
      if (!node || depth > MAX_DEPTH) return undefined;
      const names = this.ctx.lookupMaybe(node.get(N("Names")), PDFArray);
      if (names) {
        for (let i = 0; i + 1 < names.size(); i += 2) {
          const k = this.ctx.lookup(names.get(i));
          if ((k instanceof PDFString || k instanceof PDFHexString) && k.decodeText() === name) return names.get(i + 1);
        }
      }
      const kids = this.ctx.lookupMaybe(node.get(N("Kids")), PDFArray);
      if (kids) {
        for (let i = 0; i < kids.size(); i++) {
          const kid = this.ctx.lookupMaybe(kids.get(i), PDFDict);
          const limits = kid ? this.ctx.lookupMaybe(kid.get(N("Limits")), PDFArray) : undefined;
          if (limits && limits.size() === 2) {
            const lo = this.ctx.lookup(limits.get(0));
            const hi = this.ctx.lookup(limits.get(1));
            if ((lo instanceof PDFString || lo instanceof PDFHexString) && (hi instanceof PDFString || hi instanceof PDFHexString)) {
              if (name < lo.decodeText() || name > hi.decodeText()) continue;
            }
          }
          const found = visit(kid, depth + 1);
          if (found) return found;
        }
      }
      return undefined;
    };
    return visit(this.nameTree, 0);
  }
}
