import { useEffect, useRef } from "react";
import { cssColor, type Quad, type RGB } from "../annotations/model";
import type { Size } from "../geometry/coords";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import { canvasRenderSize } from "../virtualization/layout";

/** One highlight annotation as the page canvas paints it (displayed page points). */
export interface CanvasHighlight {
  quads: readonly Quad[];
  color: RGB;
  opacity: number;
}

interface Props {
  source: PdfDocumentSource;
  page: number;
  sizePt: Size;
  zoom: number;
  devicePixelRatio: number;
  /** Highlights painted into the page itself with a multiply blend (Update003). */
  highlights?: readonly CanvasHighlight[];
}

/**
 * One PDF.js canvas. It exists only while its page is inside the render window; unmounting cancels the
 * render and zeroes the canvas so WebKit releases its backing store (D12).
 *
 * Highlights are painted into this canvas with the 2D context's "multiply" operation, like a highlighter
 * on paper: the text stays dark under them. CSS `mix-blend-mode` on an overlay is not reliable here: the
 * canvas is its own GPU-composited layer in the app's WKWebView, and the blend silently fell back to
 * normal, painting opaque boxes over the text. A page with highlights keeps one clean copy of its PDF
 * render (an ImageBitmap) so highlight edits recomposite without re-rendering the PDF.
 */
export function PdfPageCanvas({ source, page, sizePt, zoom, devicePixelRatio, highlights = [] }: Props) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { width, height, renderScale } = canvasRenderSize(sizePt, zoom, devicePixelRatio);
  /** The PDF render finished for the current size (the canvas holds the clean page or a composite). */
  const rendered = useRef(false);
  /** Clean copy of the PDF render, kept only while the page has highlights. */
  const clean = useRef<ImageBitmap | null>(null);
  const latest = useRef(highlights);
  latest.current = highlights;
  /** Bumped on every composite request; stale async snapshots give up. */
  const generation = useRef(0);
  const key = JSON.stringify(highlights);

  const composite = async (): Promise<void> => {
    const canvas = ref.current;
    if (!canvas || !rendered.current) return;
    const gen = ++generation.current;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const hl = latest.current;
    if (hl.length === 0) {
      if (clean.current) {
        ctx.globalCompositeOperation = "copy";
        ctx.drawImage(clean.current, 0, 0);
        ctx.globalCompositeOperation = "source-over";
        clean.current.close();
        clean.current = null;
      }
      return;
    }
    if (!clean.current) {
      if (typeof createImageBitmap !== "function") return;
      const snap = await createImageBitmap(canvas); // the canvas is still the clean render here
      if (gen !== generation.current || !rendered.current) {
        snap.close();
        return;
      }
      clean.current = snap;
    }
    paint(ctx, clean.current, latest.current, canvas.width / sizePt.width, canvas.height / sizePt.height);
  };

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let cancelled = false;
    let cancelTask: (() => void) | null = null;
    rendered.current = false;
    clean.current?.close();
    clean.current = null;
    canvas.width = width;
    canvas.height = height;
    void source.getPage(page).then((handle) => {
      if (cancelled) return;
      const task = handle.render(canvas, renderScale);
      cancelTask = task.cancel;
      task.promise
        .then(() => {
          if (cancelled) return;
          rendered.current = true;
          void composite();
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      rendered.current = false;
      generation.current++;
      cancelTask?.();
      clean.current?.close();
      clean.current = null;
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [source, page, width, height, renderScale]);

  useEffect(() => {
    void composite();
  }, [key]);

  return <canvas ref={ref} className="pdf-canvas" data-pdf-canvas={page} />;
}

function paint(ctx: CanvasRenderingContext2D, base: ImageBitmap, highlights: readonly CanvasHighlight[], sx: number, sy: number): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "copy";
  ctx.globalAlpha = 1;
  ctx.drawImage(base, 0, 0);
  ctx.globalCompositeOperation = "multiply";
  ctx.setTransform(sx, 0, 0, sy, 0, 0);
  for (const h of highlights) {
    ctx.globalAlpha = Math.min(1, Math.max(0, h.opacity));
    ctx.fillStyle = cssColor(h.color);
    for (const [ul, ur, ll, lr] of h.quads) {
      ctx.beginPath();
      ctx.moveTo(ul.x, ul.y);
      ctx.lineTo(ur.x, ur.y);
      ctx.lineTo(lr.x, lr.y);
      ctx.lineTo(ll.x, ll.y);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}
