import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { Size } from "../geometry/coords";
import type { OpenPdf, PdfDocumentSource, PdfPageHandle, TextRun } from "./pdfSource";
import type { OutlineItem } from "../annotations/outline";
import { readTextItems } from "./textStream";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** All PDF.js data files are bundled under ./pdfjs/ by vite.config.ts — nothing is fetched remotely. */
function localAsset(path: string): string {
  return new URL(path, document.baseURI).href;
}

export const openPdfWithPdfjs: OpenPdf = async (input) => {
  const task = pdfjs.getDocument({
    ...(typeof input === "string" ? { url: input } : { data: input }),
    cMapUrl: localAsset("./pdfjs/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: localAsset("./pdfjs/standard_fonts/"),
    wasmUrl: localAsset("./pdfjs/wasm/"),
    iccUrl: localAsset("./pdfjs/iccs/"),
    // The scheme handler serves the whole file in one response.
    disableRange: true,
    disableStream: true,
    enableXfa: false,
  });
  const doc = await task.promise;
  const pageSizes: Size[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 }); // rotation applied → displayed points (D6)
    pageSizes.push({ width: vp.width, height: vp.height });
    page.cleanup();
  }
  // Printed page numbers (Update009): the PDF's /PageLabels, when it has them.
  const pageLabels = await doc.getPageLabels().catch(() => null);
  return new PdfjsDocumentSource(doc, pageSizes, pageLabels && pageLabels.length === doc.numPages ? pageLabels : null, () => void task.destroy());
};

class PdfjsDocumentSource implements PdfDocumentSource {
  constructor(
    private readonly doc: pdfjs.PDFDocumentProxy,
    readonly pageSizes: readonly Size[],
    readonly pageLabels: readonly string[] | null,
    private readonly destroyTask: () => void,
  ) {}

  async getPage(pageNumber: number): Promise<PdfPageHandle> {
    const page = await this.doc.getPage(pageNumber);
    return {
      render(canvas, renderScale) {
        const ctx = canvas.getContext("2d");
        if (!ctx) return { promise: Promise.reject(new Error("no 2d context")), cancel: () => undefined };
        const task = page.render({ canvas, canvasContext: ctx, viewport: page.getViewport({ scale: renderScale }) });
        return {
          promise: task.promise.then(() => undefined),
          cancel: () => {
            task.cancel();
            page.cleanup();
          },
        };
      },
      renderTextLayer(container) {
        const layer = new pdfjs.TextLayer({
          textContentSource: page.streamTextContent(),
          container,
          viewport: page.getViewport({ scale: 1 }),
        });
        return { promise: layer.render().then(() => undefined), cancel: () => layer.cancel() };
      },
    };
  }

  async getOutline(): Promise<OutlineItem[]> {
    const raw = await this.doc.getOutline();
    let n = 0;
    const pageOf = async (dest: string | unknown[] | null): Promise<number | null> => {
      try {
        const explicit = typeof dest === "string" ? await this.doc.getDestination(dest) : dest;
        const target = explicit?.[0];
        if (target && typeof target === "object") return (await this.doc.getPageIndex(target as Parameters<pdfjs.PDFDocumentProxy["getPageIndex"]>[0])) + 1;
        if (typeof target === "number") return target + 1;
      } catch {
        // unresolvable destination
      }
      return null;
    };
    type RawItem = { title: string; dest: string | unknown[] | null; items: RawItem[]; count?: number };
    const convert = async (items: readonly RawItem[], depth: number): Promise<OutlineItem[]> => {
      const out: OutlineItem[] = [];
      for (const it of items) {
        out.push({
          id: `j${++n}`,
          title: it.title,
          page: await pageOf(it.dest),
          children: depth < 32 ? await convert(it.items ?? [], depth + 1) : [],
          open: (it.count ?? 0) > 0,
        });
      }
      return out;
    };
    return raw ? convert(raw as unknown as RawItem[], 0) : [];
  }

  async getTextRuns(pageNumber: number): Promise<TextRun[]> {
    const page = await this.doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const items = await readTextItems(page);
    const runs: TextRun[] = [];
    for (const item of items) {
      if (!("str" in item)) continue;
      if (!item.str) {
        // PDF.js reports most line ends as an empty run with hasEOL: mark the run before it instead.
        const last = runs[runs.length - 1];
        if (item.hasEOL && last) last.eol = true;
        continue;
      }
      const [, , , , e, f] = item.transform as number[];
      const [x1, y1] = viewport.convertToViewportPoint(e!, f!);
      const [x2, y2] = viewport.convertToViewportPoint(e! + item.width, f! + item.height);
      runs.push({
        str: item.str,
        rect: { x: Math.min(x1!, x2!), y: Math.min(y1!, y2!), width: Math.abs(x2! - x1!), height: Math.abs(y2! - y1!) },
        ...(item.hasEOL ? { eol: true } : {}),
      });
    }
    return runs;
  }

  getData(): Promise<Uint8Array> {
    return this.doc.getData();
  }

  destroy(): void {
    void this.doc.cleanup();
    this.destroyTask();
  }
}
