import type { Rect, Size } from "../geometry/coords";
import type { OutlineItem } from "../annotations/outline";

/** One run of page text, its box in displayed page points (top-left origin). */
export interface TextRun {
  str: string;
  rect: Rect;
  /** The run ends a line (PDF.js `hasEOL`): find (Update006) reads it as a space. */
  eol?: boolean;
}

/** A running render; cancel() releases it when the page scrolls out of the render window. */
export interface PageRenderTask {
  promise: Promise<void>;
  cancel(): void;
}

export interface PdfPageHandle {
  /** Renders at `renderScale` device pixels per page point into `canvas` (already sized by the caller). */
  render(canvas: HTMLCanvasElement, renderScale: number): PageRenderTask;
  /**
   * Lays out the page's invisible, selectable text runs in `container` (PDF.js TextLayer), positioned in
   * percentages so the container's `--total-scale-factor` (the zoom) scales them. Optional: test fakes
   * have no text.
   */
  renderTextLayer?(container: HTMLElement): PageRenderTask;
}

/**
 * Renderer-agnostic document handle. Production: PdfjsDocumentSource. Tests: a fake with fixed page
 * sizes, so layout, virtualization and mounting run without PDF.js or a canvas implementation.
 */
export interface PdfDocumentSource {
  /** Displayed size (rotation applied) of each page, in PDF points; index i = page i+1. */
  readonly pageSizes: readonly Size[];
  /** The printed (nominal) page numbers from the PDF's page labels (Update009), index i = page i+1; absent when the PDF has none. */
  readonly pageLabels?: readonly string[] | null;
  getPage(pageNumber: number): Promise<PdfPageHandle>;
  /** The document outline as PDF.js reads it (read-only; used when pdf-lib cannot take the file). Optional for fakes. */
  getOutline?(): Promise<OutlineItem[]>;
  /** The page's text runs, for showing what a highlight covers and for find (Update006). Optional for fakes. */
  getTextRuns?(pageNumber: number): Promise<TextRun[]>;
  /** Original PDF bytes, for flattened export. */
  getData(): Promise<Uint8Array>;
  destroy(): void;
}

/** Opens a PDF from a URL (PDF.js fetches it) or from bytes already in memory (ownership passes to PDF.js). */
export type OpenPdf = (input: string | Uint8Array) => Promise<PdfDocumentSource>;
