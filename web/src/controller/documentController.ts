import { AnnotationStore } from "../annotations/annotationStore";
import {
  FREETEXT_SIZES,
  freeTextRect,
  FREETEXT_MIN_WIDTH,
  newFreeTextWidth,
  clampFreeTextWidth,
  INK_WIDTHS,
  inkBounds,
  isTextMarkup,
  NOTE_SIZE,
  PALETTE,
  boundsOfQuads,
  hitTest,
  sameColor,
  simplifyPath,
  type Annot,
  type AnnotKind,
  type Measure,
  type Quad,
  type RGB,
  type TextMarkupKind,
} from "../annotations/model";
import type { AnnotatedPdf } from "../annotations/pdfAnnotations";
import { addBookmark, removeOutlineItem, updateOutlineItem, type OutlineItem } from "../annotations/outline";
import { BRIDGE_PROTOCOL_VERSION, type FindAction, type NativeToWebMessage, type Platform, type StorageMode } from "../bridge/protocol";
import type { BridgeTransport } from "../bridge/transport";
import { bytesToBase64, flattenPdf, markedFileName, type RasterizePage } from "../export/flatten";
import type { Point, Size } from "../geometry/coords";
import type { OpenPdf, PdfDocumentSource } from "../pdf/pdfSource";
import { parseSidecar, type SidecarElement, type SidecarPdfInfo } from "../sidecar/schema";
import { SceneStore, type FlushTrigger, type Scheduler } from "../sidecar/sceneStore";

/** Kinds of source-backed elements the dialogs create: LaTeX equations and Markdown notes. */
export type RichKind = "equation" | "markdown";

/** What the single live editor exposes for equations / Markdown notes (implemented by the Excalidraw adapter). */
export interface LiveEditorHandle {
  /** Esc in Markup (Update007): switch to the selection tool when nothing is selected or being drawn. */
  escapeToSelect(): boolean;
  insertRich(kind: RichKind, source: string): void;
  updateRich(id: string, source: string): void;
}

export interface SelectedRich {
  id: string;
  kind: RichKind;
  source: string;
}

/** reading; markup = Excalidraw (sidecar); annotate = native PDF annotations written into the file. */
export type Mode = "reading" | "markup" | "annotate";

export type AnnotTool = "select" | AnnotKind;

/**
 * Text being entered: a sticky note's comment (in a dialog) or a text box (edited in place on the page).
 * A new one at `at`, or editing annotation `id`.
 */
export interface AnnotTextEdit {
  kind: "note" | "freetext";
  page: number;
  at: Point;
  id: string | null;
  text: string;
  /** Text box only: outer width in points; the text wraps inside it. */
  width: number;
}

export interface AnnotState {
  /** False when the PDF cannot take annotations (encrypted, or pdf-lib cannot parse it), or is signed and the user has not chosen to annotate it anyway. */
  available: boolean;
  /** The PDF has a digital signature that saving would break: the banner offers to annotate anyway. */
  signed: boolean;
  unavailableReason: string | null;
  tool: AnnotTool;
  colors: Record<AnnotKind, RGB>;
  inkWidth: number;
  textSize: number;
  selectedId: string | null;
  /** Bumped on every model change so page layers re-render. */
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Last save error, shown in a banner until a save succeeds. */
  saveError: string | null;
  textEdit: AnnotTextEdit | null;
}

export const SIGNED_REASON = "This PDF is digitally signed. Saving annotations or bookmarks into it breaks the signature.";

const DEFAULT_ANNOT: AnnotState = {
  available: false,
  signed: false,
  unavailableReason: null,
  tool: "highlight",
  colors: {
    highlight: PALETTE[0]!.color,
    underline: PALETTE[4]!.color,
    strikeout: PALETTE[4]!.color,
    note: PALETTE[0]!.color,
    ink: PALETTE[4]!.color,
    freetext: PALETTE[5]!.color,
  },
  inkWidth: INK_WIDTHS[1],
  textSize: FREETEXT_SIZES[1],
  selectedId: null,
  revision: 0,
  canUndo: false,
  canRedo: false,
  saveError: null,
  textEdit: null,
};

export interface ControllerState {
  phase: "waiting" | "loading" | "ready" | "error";
  error: string | null;
  fileName: string;
  platform: Platform;
  storageMode: StorageMode;
  readOnly: boolean;
  mode: Mode;
  /** Page that hosts the single live Excalidraw instance in markup mode. */
  activePage: number | null;
  pageSizes: readonly Size[];
  warnings: string[];
  exporting: boolean;
  /** Print (Update005): the flattened PDF is being prepared for the system print dialog. */
  printing: boolean;
  /** Bumped when the scene is replaced from disk, so the live instance remounts with fresh data. */
  sceneEpoch: number;
  /** The single selected element in the live editor, when it is an equation or Markdown note. */
  selectedRich: SelectedRich | null;
  /** True while a live editor is mounted and can take a new equation / note. */
  canInsertRich: boolean;
  /** Incremented when the user double-clicks (or presses Enter on) the selected equation / note. */
  richEditRequest: number;
  /** Native PDF annotations (Annotate mode). */
  annot: AnnotState;
  /** The PDF's folder is not granted (iOS): entering Markup asks the shell to grant it first. */
  markupNeedsGrant: boolean;
  /** The PDF's outline (Update004): the Outline tree and the Bookmarks list of the sidebar. */
  outline: readonly OutlineItem[];
  /** False when the outline can only be read (pdf-lib cannot write this PDF). */
  outlineEditable: boolean;
  /** Find (Update006): the latest Edit ▸ Find request from the native menu; `nonce` tells repeats apart. */
  findRequest: { action: FindAction; nonce: number } | null;
}

export interface ControllerDeps {
  transport: BridgeTransport;
  openPdf: OpenPdf;
  rasterize: RasterizePage;
  scheduler: Scheduler;
  /**
   * Native annotations: fetches the PDF bytes and parses its annotations. Absent (tests that only cover
   * Excalidraw markup) → PDF.js loads the URL itself and Annotate mode is unavailable.
   */
  loadAnnotations?: (pdfURL: string) => Promise<{ bytes: Uint8Array; annotated: AnnotatedPdf | null; reason: string | null }>;
}

const INITIAL: ControllerState = {
  phase: "waiting",
  error: null,
  fileName: "",
  platform: "browser",
  storageMode: "sibling",
  readOnly: false,
  mode: "reading",
  activePage: null,
  pageSizes: [],
  warnings: [],
  exporting: false,
  printing: false,
  sceneEpoch: 0,
  selectedRich: null,
  canInsertRich: false,
  richEditRequest: 0,
  annot: DEFAULT_ANNOT,
  markupNeedsGrant: false,
  outline: [],
  outlineEditable: false,
  findRequest: null,
};

/**
 * Orchestrates one open document: bridge messages, the SceneStore, the active page and export.
 * Framework-free; React subscribes through subscribe()/getState() (useSyncExternalStore).
 */
export class DocumentController {
  private state: ControllerState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private store: SceneStore | null = null;
  private source: PdfDocumentSource | null = null;
  private pdfInfo: SidecarPdfInfo | null = null;
  private nextRequest = 1;
  private readonly pendingSaves = new Map<string, (ok: boolean) => void>();
  private unsubscribe: (() => void) | null = null;
  private liveEditor: LiveEditorHandle | null = null;
  private annotated: AnnotatedPdf | null = null;
  private annotStore: AnnotationStore | null = null;
  private readonly pendingPdfSaves = new Map<string, (ok: boolean) => void>();
  /** The page Markup was asked for while the shell's folder prompt is up. */
  private markupRequestPage: number | null = null;
  /** markupAccess asked to start in Markup before the document finished loading. */
  private startInMarkupWhenReady = false;
  /** The ink annotation consecutive strokes join (same page, colour and width) until the tool changes. */
  private inkGroup: string | null = null;

  constructor(private readonly deps: ControllerDeps) {}

  // ---- external store -----------------------------------------------------------------------------

  getState = (): ControllerState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(patch: Partial<ControllerState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // ---- lifecycle ----------------------------------------------------------------------------------

  start(): void {
    this.unsubscribe = this.deps.transport.onMessage((m) => void this.handle(m));
    this.deps.transport.send({ type: "ready", protocolVersion: BRIDGE_PROTOCOL_VERSION });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.store?.dispose();
    this.annotStore?.dispose();
    this.source?.destroy();
  }

  get pdfSource(): PdfDocumentSource | null {
    return this.source;
  }

  elements(page: number): readonly SidecarElement[] {
    return this.store?.elements(page) ?? [];
  }

  revision(page: number): number {
    return this.store?.revision(page) ?? 0;
  }

  get hasDirtyPages(): boolean {
    return this.store?.hasDirtyPages ?? false;
  }

  /** Live Excalidraw onChange → store (debounced save inside the store). */
  updatePage = (page: number, elements: readonly unknown[]): void => {
    if (this.store?.updatePage(page, elements)) this.set({});
  };

  // ---- equations & Markdown notes ---------------------------------------------------------------

  /** Registered by the live editor on mount (null on unmount). */
  /**
   * Esc (Update007). Annotate: deselect the selected annotation, or else switch to the Select tool. Markup: switch Excalidraw to its selection tool when nothing is selected or being drawn. Returns true when Esc was used here (the caller then stops the key).
   */
  escape = (): boolean => {
    if (this.state.mode === "annotate") {
      const { selectedId, tool, textEdit } = this.state.annot;
      if (textEdit) return false;
      if (selectedId) {
        this.selectAnnot(null);
        return true;
      }
      if (tool !== "select") {
        this.setAnnotTool("select");
        return true;
      }
      return false;
    }
    if (this.state.mode === "markup") return this.liveEditor?.escapeToSelect() ?? false;
    return false;
  };

  setLiveEditor = (handle: LiveEditorHandle | null): void => {
    this.liveEditor = handle;
    if (this.state.canInsertRich !== (handle !== null)) this.set({ canInsertRich: handle !== null });
  };

  setSelectedRich = (selection: SelectedRich | null): void => {
    const cur = this.state.selectedRich;
    if (cur?.id === selection?.id && cur?.source === selection?.source && cur?.kind === selection?.kind) return;
    this.set({ selectedRich: selection });
  };

  requestRichEdit = (): void => {
    if (this.state.selectedRich) this.set({ richEditRequest: this.state.richEditRequest + 1 });
  };

  /** Inserts a new equation / note, or replaces the source of `editId`. False when no live editor exists. */
  commitRich(kind: RichKind, source: string, editId: string | null): boolean {
    if (!this.liveEditor || this.state.readOnly) return false;
    if (editId) this.liveEditor.updateRich(editId, source);
    else this.liveEditor.insertRich(kind, source);
    return true;
  }

  // ---- modes & active page (D5) -------------------------------------------------------------------

  /** Switch between reading, markup and annotate. Leaving an editing mode flushes immediately (D8). */
  setMode(mode: Mode, initialActivePage: number | null): void {
    if (mode === this.state.mode) return;
    if (mode === "annotate" && !this.state.annot.available) return;
    if (mode === "markup" && this.state.markupNeedsGrant) {
      // Excalidraw markup is opt-in: the folder prompt appears only now, not when the PDF opens.
      this.markupRequestPage = initialActivePage;
      this.deps.transport.send({ type: "requestMarkupGrant" });
      return;
    }
    if (this.state.mode !== "reading") void this.flush("modeExit");
    this.inkGroup = null;
    // Annotate always starts with Select (Update003 follow-up).
    const annot = { ...this.state.annot, selectedId: null, textEdit: null, ...(mode === "annotate" ? { tool: "select" as const } : {}) };
    this.set({ mode, activePage: mode === "markup" ? initialActivePage : null, annot });
    this.deps.transport.send({ type: "modeChanged", mode });
  }

  /** Moves the single live instance to `page`, flushing the page it leaves first (D5, D8). */
  activatePage(page: number): void {
    if (this.state.mode !== "markup" || page === this.state.activePage) return;
    if (page < 1 || page > this.state.pageSizes.length) return;
    void this.flush("pageSwitch");
    this.set({ activePage: page });
  }

  /** Saves both the Excalidraw sidecar and the PDF's annotations; true when either wrote something. */
  async flush(trigger: FlushTrigger): Promise<boolean> {
    const [scene, annots] = await Promise.all([
      this.store ? this.store.flush(trigger) : Promise.resolve(false),
      this.annotStore ? this.annotStore.flush(trigger) : Promise.resolve(false),
    ]);
    return scene || annots;
  }

  // ---- native annotations (Update002) -------------------------------------------------------------

  /** Topmost annotation at `p` (displayed points) on `page`, within `slop` points. */
  annotationAt(page: number, p: Point, slop: number): Annot | null {
    return hitTest(this.annotationsFor(page), p, slop);
  }

  /** True when an Excalidraw markup element on `page` covers `p` (its bounds, within `slop` points). */
  markupElementAt(page: number, p: Point, slop: number): boolean {
    return this.elements(page).some((el) => {
      const b = elementBounds(el);
      return b !== null && p.x >= b.x - slop && p.x <= b.x + b.width + slop && p.y >= b.y - slop && p.y <= b.y + b.height + slop;
    });
  }

  /** The user accepts that saving into this signed PDF breaks its signature: annotations and bookmarks become editable. */
  annotateSigned = (): void => {
    if (!this.state.annot.signed || !this.annotated) return;
    this.set({
      outlineEditable: this.annotated.outline !== null,
      annot: { ...this.state.annot, signed: false, available: true, unavailableReason: null },
    });
  };

  /** Double-click on an annotation outside Annotate mode: switch to Annotate with it selected. */
  openAnnotation(id: string): void {
    if (!this.state.annot.available) return;
    if (this.state.mode !== "annotate") this.setMode("annotate", null);
    this.setAnnotTool("select");
    this.selectAnnot(id);
  }

  /** Right-click → Highlight / Underline on a text selection (any mode; saved into the PDF). */
  markSelection(kind: TextMarkupKind, parts: readonly { page: number; quads: readonly Quad[] }[]): void {
    if (!this.state.annot.available) return;
    this.inkGroup = null;
    for (const part of parts) this.addTextMarkup(part.page, kind, part.quads);
  }

  /**
   * Annotate mode, a colour clicked while PDF text is selected (Update009): marks the selection with `kind` in `color`, and makes `color` that tool's colour from now on.
   */
  markSelectionWithColor(kind: TextMarkupKind, color: RGB, parts: readonly { page: number; quads: readonly Quad[] }[]): void {
    if (!this.state.annot.available) return;
    this.patchAnnot({ colors: { ...this.state.annot.colors, [kind]: color } });
    this.markSelection(kind, parts);
  }

  annotationsFor(page: number): Annot[] {
    return this.annotStore?.forPage(page) ?? [];
  }

  /** Every native annotation of the document (the sidebar's Annotations list). */
  allAnnotations(): readonly Annot[] {
    return this.annotStore?.all ?? [];
  }

  annotation(id: string): Annot | undefined {
    return this.annotStore?.get(id);
  }

  private patchAnnot(patch: Partial<AnnotState>): void {
    this.set({ annot: { ...this.state.annot, ...patch } });
  }

  private syncAnnot(): void {
    const s = this.annotStore;
    if (!s) return;
    const selectedId = this.state.annot.selectedId && s.get(this.state.annot.selectedId) ? this.state.annot.selectedId : null;
    this.patchAnnot({ revision: s.revision, canUndo: s.canUndo, canRedo: s.canRedo, selectedId });
  }

  setAnnotTool = (tool: AnnotTool): void => {
    this.inkGroup = null;
    this.patchAnnot({ tool, selectedId: tool === "select" ? this.state.annot.selectedId : null });
  };

  /** Sets the colour for the current tool, and recolours the selected annotation. */
  setAnnotColor = (color: RGB): void => {
    this.inkGroup = null;
    const { tool, selectedId, colors } = this.state.annot;
    const selected = selectedId ? this.annotStore?.get(selectedId) : undefined;
    const kind: AnnotKind | null = selected ? selected.kind : tool === "select" ? null : tool;
    if (selected && !sameColor(selected.color, color)) this.annotStore?.update(selected.id, { color });
    if (kind) this.patchAnnot({ colors: { ...colors, [kind]: color } });
  };

  setInkWidth = (width: number): void => {
    this.inkGroup = null;
    const sel = this.selectedAnnot();
    if (sel?.kind === "ink" && sel.paths) {
      this.annotStore?.update(sel.id, { strokeWidth: width, rect: inkBounds(sel.paths, width) });
    }
    this.patchAnnot({ inkWidth: width });
  };

  setTextSize = (size: number): void => {
    const sel = this.selectedAnnot();
    if (sel?.kind === "freetext" && this.annotated) {
      const rect = freeTextRect({ x: sel.rect.x, y: sel.rect.y }, sel.contents, size, sel.rect.width, this.annotated.measure);
      this.annotStore?.update(sel.id, { fontSize: size, rect });
    }
    this.patchAnnot({ textSize: size });
  };

  selectAnnot = (id: string | null): void => {
    if (id === this.state.annot.selectedId) return;
    this.inkGroup = null;
    // The width / size pickers show the selected annotation's own value.
    const a = id ? this.annotStore?.get(id) : undefined;
    this.patchAnnot({
      selectedId: id,
      ...(a?.kind === "ink" && a.strokeWidth ? { inkWidth: a.strokeWidth } : {}),
      ...(a?.kind === "freetext" && a.fontSize ? { textSize: a.fontSize } : {}),
    });
  };

  selectedAnnot(): Annot | undefined {
    const id = this.state.annot.selectedId;
    return id ? this.annotStore?.get(id) : undefined;
  }

  deleteSelectedAnnot = (): void => {
    const id = this.state.annot.selectedId;
    if (!id) return;
    this.annotStore?.remove(id);
    this.patchAnnot({ selectedId: null });
  };

  undoAnnot = (): void => {
    this.inkGroup = null;
    this.annotStore?.undo();
  };

  redoAnnot = (): void => {
    this.inkGroup = null;
    this.annotStore?.redo();
  };

  addTextMarkup(page: number, kind: TextMarkupKind, quads: readonly Quad[]): void {
    if (!this.annotated || !this.annotStore || quads.length === 0) return;
    this.annotStore.add({
      id: this.annotated.newId(),
      page,
      kind,
      color: this.state.annot.colors[kind],
      opacity: 1,
      rect: boundsOfQuads(quads),
      quads,
      contents: "",
    });
  }

  /** One pen stroke. Consecutive strokes with the same page, colour and width join one Ink annotation. */
  addInkStroke(page: number, rawPath: readonly Point[]): void {
    if (!this.annotated || !this.annotStore || rawPath.length === 0) return;
    const path = simplifyPath(rawPath);
    const { colors, inkWidth } = this.state.annot;
    const color = colors.ink;
    const group = this.inkGroup ? this.annotStore.get(this.inkGroup) : undefined;
    if (group && group.page === page && sameColor(group.color, color) && group.strokeWidth === inkWidth) {
      const paths = [...(group.paths ?? []), path];
      this.annotStore.update(group.id, { paths, rect: inkBounds(paths, inkWidth) });
      return;
    }
    const id = this.annotated.newId();
    this.annotStore.add({ id, page, kind: "ink", color, opacity: 1, rect: inkBounds([path], inkWidth), paths: [path], strokeWidth: inkWidth, contents: "" });
    this.inkGroup = id;
  }

  /** Moves a note, free text or ink annotation by (dx, dy) displayed points. */
  moveAnnot(id: string, dx: number, dy: number): void {
    const a = this.annotStore?.get(id);
    if (!a || isTextMarkup(a.kind) || (dx === 0 && dy === 0)) return;
    const rect = { ...a.rect, x: a.rect.x + dx, y: a.rect.y + dy };
    const paths = a.paths?.map((p) => p.map((q) => ({ x: q.x + dx, y: q.y + dy })));
    this.inkGroup = null;
    this.annotStore?.update(id, paths ? { rect, paths } : { rect });
  }

  /** Width of `text` in the font text boxes are written with (Helvetica); a rough estimate without a PDF. */
  measureText: Measure = (text, size) => this.annotated?.measure(text, size) ?? text.length * size * 0.55;

  /** Starts entering text: a new note / text box at `at`, or editing `id`. */
  beginAnnotText(kind: "note" | "freetext", page: number, at: Point, id: string | null = null): void {
    const existing = id ? this.annotStore?.get(id) : undefined;
    const text = existing?.contents ?? "";
    const pageWidth = this.state.pageSizes[page - 1]?.width ?? at.x + 240;
    const width = existing ? clampFreeTextWidth(existing.rect.x, existing.rect.width, pageWidth) : newFreeTextWidth(at.x, pageWidth);
    this.patchAnnot({ textEdit: { kind, page, at: existing ? { x: existing.rect.x, y: existing.rect.y } : at, id, text, width } });
  }

  /** Text-box resize handle: a new outer width (the height follows the re-wrapped text). */
  resizeFreeText(id: string, width: number): void {
    const a = this.annotStore?.get(id);
    if (!a || a.kind !== "freetext") return;
    const pageWidth = this.state.pageSizes[a.page - 1]?.width ?? Infinity;
    const w = clampFreeTextWidth(a.rect.x, Math.max(FREETEXT_MIN_WIDTH, width), pageWidth);
    if (Math.abs(w - a.rect.width) < 0.5) return;
    this.annotStore?.update(id, { rect: freeTextRect({ x: a.rect.x, y: a.rect.y }, a.contents, a.fontSize ?? this.state.annot.textSize, w, this.measureText) });
  }

  editSelectedAnnotText = (): void => {
    const a = this.selectedAnnot();
    if (a && (a.kind === "note" || a.kind === "freetext")) this.beginAnnotText(a.kind, a.page, { x: a.rect.x, y: a.rect.y }, a.id);
  };

  cancelAnnotText = (): void => this.patchAnnot({ textEdit: null });

  /** Dialog OK: creates or updates the note / free text. Empty free text deletes it. */
  commitAnnotText = (text: string): void => {
    const edit = this.state.annot.textEdit;
    const store = this.annotStore;
    const annotated = this.annotated;
    this.patchAnnot({ textEdit: null });
    if (!edit || !store || !annotated) return;
    const existing = edit.id ? store.get(edit.id) : undefined;
    if (edit.kind === "freetext") {
      const size = existing?.fontSize ?? this.state.annot.textSize;
      if (!text.trim()) {
        if (existing) store.remove(existing.id);
        return;
      }
      const rect = freeTextRect(existing ? { x: existing.rect.x, y: existing.rect.y } : edit.at, text, size, edit.width, annotated.measure);
      if (existing) {
        // Unchanged text leaves the annotation (and another app's box size) untouched.
        if (existing.contents !== text) store.update(existing.id, { contents: text, rect });
      } else {
        const id = annotated.newId();
        store.add({ id, page: edit.page, kind: "freetext", color: this.state.annot.colors.freetext, opacity: 1, rect, contents: text, fontSize: size });
        this.patchAnnot({ selectedId: id });
      }
      return;
    }
    if (existing) {
      store.update(existing.id, { contents: text });
      return;
    }
    const id = annotated.newId();
    const rect = { x: edit.at.x - NOTE_SIZE / 2, y: edit.at.y - NOTE_SIZE / 2, width: NOTE_SIZE, height: NOTE_SIZE };
    store.add({ id, page: edit.page, kind: "note", color: this.state.annot.colors.note, opacity: 1, rect, contents: text });
    this.patchAnnot({ selectedId: id });
  };

  // ---- bookmarks / outline (Update004) ------------------------------------------------------------

  /** Adds a bookmark (a top-level outline entry) for `page`; returns its id, or null when read-only. */
  addBookmark = (page: number, title?: string): string | null => {
    const outline = this.annotated?.outline;
    if (!outline || !this.state.outlineEditable || page < 1 || page > this.state.pageSizes.length) return null;
    const id = outline.newId();
    this.setOutline(addBookmark(this.state.outline, { id, title: title?.trim() || `Page ${page}`, page, children: [], open: false }));
    return id;
  };

  renameBookmark = (id: string, title: string): void => {
    const t = title.trim();
    if (!t) return;
    this.setOutline(updateOutlineItem(this.state.outline, id, (it) => (it.title === t ? it : { ...it, title: t })));
  };

  /** Points an entry at another page (e.g. the page now showing). */
  retargetBookmark = (id: string, page: number): void => {
    if (page < 1 || page > this.state.pageSizes.length) return;
    this.setOutline(updateOutlineItem(this.state.outline, id, (it) => (it.page === page ? it : { ...it, page })));
  };

  /** Deletes an entry; its sub-entries move up into its place. */
  deleteBookmark = (id: string): void => {
    this.setOutline(removeOutlineItem(this.state.outline, id));
  };

  private setOutline(next: OutlineItem[]): void {
    if (!this.state.outlineEditable || JSON.stringify(next) === JSON.stringify(this.state.outline)) return;
    this.set({ outline: next });
    this.annotStore?.markChanged(); // written into the PDF with the annotations (1 s debounce)
  }

  // ---- bridge -------------------------------------------------------------------------------------

  private async handle(message: NativeToWebMessage): Promise<void> {
    switch (message.type) {
      case "openDocument":
        await this.open(message);
        return;
      case "saveResult": {
        const resolve = this.pendingSaves.get(message.requestId);
        this.pendingSaves.delete(message.requestId);
        if (message.storageMode !== this.state.storageMode) this.set({ storageMode: message.storageMode });
        if (!message.ok) this.log("error", `save failed: ${message.error ?? "unknown error"}`);
        resolve?.(message.ok);
        return;
      }
      case "flushRequest": {
        const saved = await this.flush(message.reason);
        this.deps.transport.send({ type: "flushComplete", requestId: message.requestId, saved });
        return;
      }
      case "reloadScene":
        this.reload(message.sidecarJSON);
        return;
      case "requestExport":
        await this.exportFlattened();
        return;
      case "requestPrint":
        await this.print();
        return;
      case "find":
        this.set({ findRequest: { action: message.action, nonce: (this.state.findRequest?.nonce ?? 0) + 1 } });
        return;
      case "markupAccess":
        this.set({ markupNeedsGrant: message.needsGrant });
        if (message.startInMarkup) {
          if (this.state.phase === "ready") this.setMode("markup", 1);
          else this.startInMarkupWhenReady = true;
        }
        return;
      case "enterMarkup":
        this.set({ markupNeedsGrant: false });
        if (this.state.phase === "ready") this.setMode("markup", this.markupRequestPage ?? 1);
        this.markupRequestPage = null;
        return;
      case "pdfSaveResult": {
        const resolve = this.pendingPdfSaves.get(message.requestId);
        this.pendingPdfSaves.delete(message.requestId);
        if (!message.ok) this.log("error", `PDF save failed: ${message.error ?? "unknown error"}`);
        this.patchAnnot({ saveError: message.ok ? null : (message.error ?? "unknown error") });
        resolve?.(message.ok);
        return;
      }
    }
  }

  private async open(m: Extract<NativeToWebMessage, { type: "openDocument" }>): Promise<void> {
    this.store?.dispose();
    this.annotStore?.dispose();
    this.source?.destroy();
    this.store = null;
    this.annotStore = null;
    this.annotated = null;
    this.source = null;
    const tools = this.rememberedTools();
    this.startInMarkupWhenReady = false;
    this.markupRequestPage = null;
    this.set({ ...INITIAL, phase: "loading", fileName: m.fileName, platform: m.platform, storageMode: m.storageMode });
    try {
      let display: string | Uint8Array = m.pdfURL;
      let annotReason: string | null = "Annotations are not available here.";
      if (this.deps.loadAnnotations) {
        try {
          const loaded = await this.deps.loadAnnotations(m.pdfURL);
          this.annotated = loaded.annotated;
          annotReason = loaded.reason;
          display = loaded.annotated ? loaded.annotated.displayBytes : loaded.bytes;
        } catch (error) {
          annotReason = `Could not read the PDF's annotations: ${(error as Error).message}`;
          this.log("warn", annotReason);
        }
      }
      const source = await this.deps.openPdf(display);
      this.source = source;
      if (this.annotated && this.annotated.pageCount !== source.pageSizes.length) {
        annotReason = "PDF.js and pdf-lib disagree about this PDF's pages, so annotations are turned off.";
        this.annotated = null;
      }
      if (this.annotated) {
        this.annotStore = new AnnotationStore(this.annotated.initial, this.persistPdf, this.deps.scheduler, () => this.syncAnnot());
      }
      let outline: readonly OutlineItem[] = this.annotated?.outline?.initial ?? [];
      const signed = this.annotated?.signed ?? false;
      if (signed) annotReason = SIGNED_REASON;
      const outlineEditable = this.annotated?.outline != null && !signed;
      if (this.annotated?.outline == null && source.getOutline) outline = await source.getOutline().catch(() => []);
      const pdf: SidecarPdfInfo = { fileName: m.fileName, pageCount: source.pageSizes.length, sha256: m.sha256 };
      this.pdfInfo = pdf;
      const parsed = parseSidecar(m.sidecarJSON, pdf);
      for (const w of parsed.warnings) this.log("warn", w);
      const store = new SceneStore(parsed.sidecar, pdf, this.persist, this.deps.scheduler, parsed.readOnly);
      store.onDirtyChange((dirty) => this.deps.transport.send({ type: "dirtyChanged", dirty }));
      this.store = store;
      this.set({
        phase: "ready",
        pageSizes: source.pageSizes,
        readOnly: parsed.readOnly,
        warnings: parsed.warnings,
        outline,
        outlineEditable,
        annot: { ...DEFAULT_ANNOT, ...tools, signed, available: this.annotated !== null && !signed, unavailableReason: this.annotated && !signed ? null : annotReason },
      });
      if (this.startInMarkupWhenReady) {
        this.startInMarkupWhenReady = false;
        this.setMode("markup", 1);
      }
    } catch (error) {
      this.set({ phase: "error", error: (error as Error).message });
      this.log("error", `could not open PDF: ${(error as Error).message}`);
    }
  }

  private reload(text: string): void {
    if (!this.store || !this.pdfInfo) return;
    const parsed = parseSidecar(text, this.pdfInfo);
    for (const w of parsed.warnings) this.log("warn", w);
    this.store.replaceAll(parsed.sidecar, parsed.readOnly);
    this.set({ readOnly: parsed.readOnly, sceneEpoch: this.state.sceneEpoch + 1 });
  }

  private readonly persist = (sidecarJSON: string): Promise<boolean> => {
    const requestId = `save-${this.nextRequest++}`;
    return new Promise<boolean>((resolve) => {
      this.pendingSaves.set(requestId, resolve);
      this.deps.transport.send({ type: "saveScene", requestId, sidecarJSON });
    });
  };

  /** Serializes the annotations into the PDF and asks the shell to write it over the original file. */
  private readonly persistPdf = async (annots: readonly Annot[]): Promise<boolean> => {
    if (!this.annotated) return false;
    const bytes = await this.annotated.save(annots, this.state.outlineEditable ? this.state.outline : undefined);
    const requestId = `pdf-${this.nextRequest++}`;
    return new Promise<boolean>((resolve) => {
      this.pendingPdfSaves.set(requestId, resolve);
      this.deps.transport.send({ type: "savePdf", requestId, pdfBase64: bytesToBase64(bytes) });
    });
  };

  /** Tool colours / sizes carried over from the previous document in this web view. */
  private rememberedTools(): Partial<AnnotState> {
    const { tool, colors, inkWidth, textSize } = this.state.annot;
    return { tool, colors, inkWidth, textSize };
  }

  // ---- export (D9) --------------------------------------------------------------------------------

  async exportFlattened(): Promise<void> {
    if (!this.source || !this.store || this.state.exporting || this.state.printing) return;
    this.set({ exporting: true });
    try {
      const bytes = await this.flattenedBytes();
      this.deps.transport.send({
        type: "exportReady",
        fileName: markedFileName(this.state.fileName),
        pdfBase64: bytesToBase64(bytes),
      });
    } catch (error) {
      this.deps.transport.send({ type: "exportFailed", message: (error as Error).message });
    } finally {
      this.set({ exporting: false });
    }
  }

  /**
   * Print (Update005): the same flattened PDF as export (Excalidraw markup drawn in, native annotations
   * kept), handed to the shell, which opens the system print dialog. Never changes the original PDF.
   */
  async print(): Promise<void> {
    if (!this.source || !this.store || this.state.exporting || this.state.printing) return;
    this.set({ printing: true });
    try {
      const bytes = await this.flattenedBytes();
      this.deps.transport.send({
        type: "printReady",
        fileName: markedFileName(this.state.fileName),
        pdfBase64: bytesToBase64(bytes),
      });
    } catch (error) {
      this.deps.transport.send({ type: "printFailed", message: (error as Error).message });
    } finally {
      this.set({ printing: false });
    }
  }

  /** Flushes pending markup, then flattens it over the PDF (with its native annotations and outline). */
  private async flattenedBytes(): Promise<Uint8Array> {
    const source = this.source;
    const store = this.store;
    if (!source || !store) throw new Error("no document is open");
    await this.flush("manual");
    // With native annotations the display copy has them stripped: flatten the real file instead.
    const original = this.annotated && this.annotStore ? await this.annotated.save(this.annotStore.all, this.state.outlineEditable ? this.state.outline : undefined) : await source.getData();
    const pages = new Map<number, readonly SidecarElement[]>();
    for (let p = 1; p <= this.state.pageSizes.length; p++) {
      const els = store.elements(p);
      if (els.length > 0) pages.set(p, els);
    }
    const { bytes } = await flattenPdf(original, pages, this.deps.rasterize);
    return bytes;
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.deps.transport.send({ type: "log", level, message });
  }
}

/** Bounds of an Excalidraw element in page points (rotation ignored), or null for deleted / malformed ones. */
function elementBounds(el: SidecarElement): { x: number; y: number; width: number; height: number } | null {
  const e = el as Record<string, unknown>;
  if (e.isDeleted === true) return null;
  const x = Number(e.x);
  const y = Number(e.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const pts = Array.isArray(e.points) ? (e.points as unknown[]).filter((q): q is [number, number] => Array.isArray(q) && q.length >= 2) : [];
  if (pts.length > 0) {
    const xs = pts.map((q) => x + Number(q[0]));
    const ys = pts.map((q) => y + Number(q[1]));
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }
  const w = Number(e.width) || 0;
  const h = Number(e.height) || 0;
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), width: Math.abs(w), height: Math.abs(h) };
}
