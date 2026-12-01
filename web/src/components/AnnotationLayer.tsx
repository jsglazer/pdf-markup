import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  cssColor,
  FREETEXT_LINE_HEIGHT,
  FREETEXT_MIN_WIDTH,
  FREETEXT_PADDING,
  freeTextLines,
  hitTest,
  isTextMarkup,
  lineStrip,
  mergeLineRects,
  quadFromRect,
  wrapText,
  type Annot,
  type Measure,
  type Quad,
} from "../annotations/model";
import type { AnnotState, AnnotTextEdit, DocumentController, Mode } from "../controller/documentController";
import type { Point, Rect, Size } from "../geometry/coords";
import type { PdfDocumentSource } from "../pdf/pdfSource";

interface Props {
  controller: DocumentController;
  source: PdfDocumentSource;
  page: number;
  sizePt: Size;
  zoom: number;
  mode: Mode;
  annot: AnnotState;
}

/** Touch tolerance for picking an annotation, in screen pixels. */
const HIT_SLOP_PX = 8;

type Drag =
  | { kind: "text"; anchor: Range | null; start: Point; quads: Quad[] }
  | { kind: "ink"; points: Point[] }
  | { kind: "move"; id: string; start: Point; dx: number; dy: number }
  | { kind: "resize"; id: string; start: Point; width: number; dw: number }
  | { kind: "tap"; start: Point };

/**
 * Native annotations of one page (Update002): an SVG drawing them in displayed page points, plus — in
 * Annotate mode — the PDF.js text layer (for text selection) and the pointer handling for every tool.
 * Shown in all modes; it takes input only in Annotate mode.
 */
export function AnnotationLayer({ controller, source, page, sizePt, zoom, mode, annot }: Props) {
  const annots = controller.annotationsFor(page);
  const active = mode === "annotate";
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);
  const wantsText = active && isTextMarkup(annot.tool);

  // PDF.js text layer: only while a text-markup tool is in use on this page.
  useEffect(() => {
    const container = textRef.current;
    if (!wantsText || !container) return;
    let cancelled = false;
    let cancel: (() => void) | null = null;
    void source.getPage(page).then((handle) => {
      if (cancelled || !handle.renderTextLayer) return;
      const task = handle.renderTextLayer(container);
      cancel = task.cancel;
      task.promise.catch(() => undefined);
    });
    return () => {
      cancelled = true;
      cancel?.();
      container.replaceChildren();
    };
  }, [wantsText, source, page]);

  if (annots.length === 0 && !active) return null;

  const toPage = (clientX: number, clientY: number): Point => {
    const r = rootRef.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return { x: (clientX - r.left) / zoom, y: (clientY - r.top) / zoom };
  };

  /** Caret under a client point in this page's text layer (the input layer is hidden for the probe). */
  const caretAt = (clientX: number, clientY: number): Range | null => {
    const input = inputRef.current;
    const text = textRef.current;
    if (!input || !text) return null;
    input.style.pointerEvents = "none";
    let range: Range | null = null;
    try {
      const doc = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      };
      if (doc.caretRangeFromPoint) range = doc.caretRangeFromPoint(clientX, clientY);
      else if (doc.caretPositionFromPoint) {
        const pos = doc.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          range = document.createRange();
          range.setStart(pos.offsetNode, pos.offset);
        }
      }
      if (range && text.contains(range.startContainer) && range.startContainer.nodeType === Node.TEXT_NODE) return range;
      return nearestCaret(text, clientX, clientY);
    } finally {
      input.style.pointerEvents = "";
    }
  };

  /** Quads (one per line) covering the text between two carets. */
  const textQuads = (a: Range, b: Range): Quad[] => {
    const sel = document.createRange();
    const forward = a.compareBoundaryPoints(Range.START_TO_START, b) <= 0;
    const [s, e] = forward ? [a, b] : [b, a];
    sel.setStart(s.startContainer, s.startOffset);
    sel.setEnd(e.startContainer, e.startOffset);
    const root = rootRef.current?.getBoundingClientRect();
    if (!root) return [];
    const rects: Rect[] = [...sel.getClientRects()].map((r) => ({
      x: (r.left - root.left) / zoom,
      y: (r.top - root.top) / zoom,
      width: r.width / zoom,
      height: r.height / zoom,
    }));
    return mergeLineRects(rects).map(quadFromRect);
  };

  const rectQuad = (a: Point, b: Point): Quad[] => {
    const r = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
    return r.width > 2 && r.height > 2 ? [quadFromRect(r)] : [];
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || e.button !== 0 || annot.textEdit) return;
    const p = toPage(e.clientX, e.clientY);
    const tool = annot.tool;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    const selected = annot.selectedId ? annots.find((a) => a.id === annot.selectedId) : undefined;
    if (selected?.kind === "freetext" && onResizeHandle(selected, p, HIT_SLOP_PX / zoom)) {
      dragRef.current = { kind: "resize", id: selected.id, start: p, width: selected.rect.width, dw: 0 };
    } else if (tool === "select") {
      const hit = hitTest(annots, p, HIT_SLOP_PX / zoom);
      controller.selectAnnot(hit?.id ?? null);
      dragRef.current = hit && !isTextMarkup(hit.kind) ? { kind: "move", id: hit.id, start: p, dx: 0, dy: 0 } : null;
    } else if (isTextMarkup(tool)) {
      const anchor = caretAt(e.clientX, e.clientY);
      dragRef.current = { kind: "text", anchor, start: p, quads: [] };
    } else if (tool === "ink") {
      dragRef.current = { kind: "ink", points: [p] };
    } else {
      dragRef.current = { kind: "tap", start: p };
    }
    setPreview(dragRef.current);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const p = toPage(e.clientX, e.clientY);
    if (d.kind === "ink") {
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
      for (const ev of events) d.points.push(toPage(ev.clientX, ev.clientY));
    } else if (d.kind === "move") {
      d.dx = p.x - d.start.x;
      d.dy = p.y - d.start.y;
    } else if (d.kind === "resize") {
      d.dw = Math.max(FREETEXT_MIN_WIDTH - d.width, p.x - d.start.x);
    } else if (d.kind === "text") {
      if (d.anchor) {
        const caret = caretAt(e.clientX, e.clientY);
        if (caret) d.quads = textQuads(d.anchor, caret);
      } else {
        d.quads = rectQuad(d.start, p); // no text under the start (a scan): mark an area instead
      }
    }
    setPreview({ ...d } as Drag);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    setPreview(null);
    if (!d) return;
    const tool = annot.tool;
    if (d.kind === "text" && isTextMarkup(tool)) {
      controller.addTextMarkup(page, tool, d.quads);
    } else if (d.kind === "ink") {
      controller.addInkStroke(page, d.points);
    } else if (d.kind === "move") {
      controller.moveAnnot(d.id, d.dx, d.dy);
    } else if (d.kind === "resize") {
      controller.resizeFreeText(d.id, d.width + d.dw);
    } else if (d.kind === "tap" && (tool === "note" || tool === "freetext")) {
      const at = toPage(e.clientX, e.clientY);
      // The Text tool on an existing text box edits it rather than starting a new one on top of it.
      const hit = tool === "freetext" ? hitTest(annots, at, HIT_SLOP_PX / zoom) : null;
      if (hit?.kind === "freetext") {
        controller.selectAnnot(hit.id);
        controller.beginAnnotText("freetext", page, at, hit.id);
      } else controller.beginAnnotText(tool, page, at);
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (!active) return;
    const hit = hitTest(annots, toPage(e.clientX, e.clientY), HIT_SLOP_PX / zoom);
    if (hit && (hit.kind === "note" || hit.kind === "freetext")) {
      controller.selectAnnot(hit.id);
      controller.beginAnnotText(hit.kind, page, { x: hit.rect.x, y: hit.rect.y }, hit.id);
    }
  };

  const moving = preview?.kind === "move" ? preview : null;
  const resizing = preview?.kind === "resize" ? preview : null;
  const measure = controller.measureText;
  const inlineEdit = annot.textEdit?.kind === "freetext" && annot.textEdit.page === page ? annot.textEdit : null;
  /** What the layer draws for `a`: the live width while its resize handle is dragged. */
  const shown = (a: Annot): Annot =>
    resizing?.id === a.id ? { ...a, rect: { ...a.rect, width: a.rect.width + resizing.dw } } : a;
  const previewColor = isTextMarkup(annot.tool) ? annot.colors[annot.tool as Annot["kind"]] : annot.colors.ink;

  return (
    <div ref={rootRef} className={`annot-layer${active ? " active" : ""}`} data-annot-page={page}>
      {/* Highlights get their own SVG that multiply-blends as a whole with the PDF canvas below. Blending
          inside one filtered SVG would blend with the SVG's own transparent backdrop (a filter isolates it),
          which painted highlights as opaque boxes over the text whenever a style profile sets a page filter. */}
      <svg className="annot-svg annot-svg-highlights" viewBox={`0 0 ${sizePt.width} ${sizePt.height}`} preserveAspectRatio="none">
        {annots
          .filter((a) => a.kind === "highlight")
          .map((a) => (
            <g key={a.id} transform={moving?.id === a.id ? `translate(${moving.dx} ${moving.dy})` : undefined}>
              <AnnotShape a={a} />
            </g>
          ))}
        {preview?.kind === "text" &&
          annot.tool === "highlight" &&
          preview.quads.map((q, i) => <polygon key={i} points={pts([q[0], q[1], q[3], q[2]])} fill={cssColor(previewColor)} />)}
      </svg>
      <svg className="annot-svg" viewBox={`0 0 ${sizePt.width} ${sizePt.height}`} preserveAspectRatio="none">
        {annots
          .filter((a) => a.kind !== "highlight" && a.id !== inlineEdit?.id)
          .map((a) => (
            <g key={a.id} transform={moving?.id === a.id ? `translate(${moving.dx} ${moving.dy})` : undefined}>
              <AnnotShape a={shown(a)} measure={measure} />
            </g>
          ))}
        {annot.selectedId &&
          !inlineEdit &&
          annots
            .filter((a) => a.id === annot.selectedId)
            .map(shown)
            .map((a) => (
              <g key="sel">
                <rect
                  className="annot-selection"
                  x={a.rect.x - 2 + (moving?.id === a.id ? moving.dx : 0)}
                  y={a.rect.y - 2 + (moving?.id === a.id ? moving.dy : 0)}
                  width={a.rect.width + 4}
                  height={a.rect.height + 4}
                />
                {a.kind === "freetext" && active && !moving && (
                  // Resize handle: drag sideways to change the box width; the text re-wraps.
                  <rect
                    className="annot-resize-handle"
                    x={a.rect.x + a.rect.width + 2 - 3 / zoom}
                    y={a.rect.y + a.rect.height / 2 - 6 / zoom}
                    width={6 / zoom}
                    height={12 / zoom}
                    rx={2 / zoom}
                  />
                )}
              </g>
            ))}
        {preview?.kind === "text" &&
          annot.tool !== "highlight" &&
          preview.quads.map((q, i) => (
            <polygon key={i} points={pts([q[0], q[1], q[3], q[2]])} fill={cssColor(previewColor, 0.35)} />
          ))}
        {preview?.kind === "ink" && (
          <polyline
            points={pts(preview.points)}
            fill="none"
            stroke={cssColor(annot.colors.ink)}
            strokeWidth={annot.inkWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>
      {active && <div ref={textRef} className="textLayer" style={{ ["--total-scale-factor" as string]: zoom }} />}
      {active && (
        <div
          ref={inputRef}
          className={`annot-input tool-${annot.tool}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            dragRef.current = null;
            setPreview(null);
          }}
          onDoubleClick={onDoubleClick}
        />
      )}
      {active && inlineEdit && (
        <InlineTextEditor
          key={`${inlineEdit.id ?? "new"}-${inlineEdit.at.x}-${inlineEdit.at.y}`}
          edit={inlineEdit}
          zoom={zoom}
          fontSize={(inlineEdit.id ? controller.annotation(inlineEdit.id)?.fontSize : undefined) ?? annot.textSize}
          color={(inlineEdit.id ? controller.annotation(inlineEdit.id)?.color : undefined) ?? annot.colors.freetext}
          measure={measure}
          onCommit={controller.commitAnnotText}
        />
      )}
    </div>
  );
}

/** How far (in multiples of the nearest run's height) a press may miss the text and still snap to it. */
const SNAP_LINES = 1.5;

/**
 * A press that misses every text run (in the margin, between lines, past the end of a line) snaps to the
 * nearest run: its start or end when the press is beside it, otherwise the character under the press's x.
 * Null when nothing is close (a scan, or a figure) — the drag then marks an area instead.
 */
export function nearestCaret(text: HTMLElement, clientX: number, clientY: number): Range | null {
  let best: { node: Text; rect: DOMRect; score: number } | null = null;
  for (const span of text.querySelectorAll("span")) {
    const node = span.firstChild;
    if (!(node instanceof Text) || !node.data.trim()) continue;
    const r = span.getBoundingClientRect();
    if (r.height <= 0) continue;
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (dy > r.height * SNAP_LINES) continue;
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const score = dy * 4 + dx; // the same line first, then the closest run along it
    if (!best || score < best.score) best = { node, rect: r, score };
  }
  if (!best) return null;
  const { node, rect } = best;
  const range = document.createRange();
  if (clientX <= rect.left) range.setStart(node, 0);
  else if (clientX >= rect.right) range.setStart(node, node.data.length);
  else {
    const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    const inside = doc.caretRangeFromPoint?.(clientX, (rect.top + rect.bottom) / 2);
    if (inside && inside.startContainer === node) return inside;
    range.setStart(node, Math.round((node.data.length * (clientX - rect.left)) / rect.width));
  }
  return range;
}

function pts(points: readonly Point[]): string {
  return points.map((p) => `${p.x},${p.y}`).join(" ");
}

/** True when `p` (page points) is on the resize handle at the middle of a text box's right edge. */
function onResizeHandle(a: Annot, p: Point, slop: number): boolean {
  const x = a.rect.x + a.rect.width + 2;
  const y = a.rect.y + a.rect.height / 2;
  return Math.abs(p.x - x) <= slop && Math.abs(p.y - y) <= Math.max(slop, 6);
}

/**
 * A text box edited in place: a textarea over the box, in the box's font, size, colour and width, that
 * grows as the text wraps. Click elsewhere, Esc or ⌘↩ finishes; an empty box is removed.
 */
function InlineTextEditor(p: { edit: AnnotTextEdit; zoom: number; fontSize: number; color: Annot["color"]; measure: Measure; onCommit: (text: string) => void }) {
  const { edit, zoom, fontSize, measure } = p;
  const [text, setText] = useState(edit.text);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const done = useRef(false);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    p.onCommit(ref.current?.value ?? text);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const lines = Math.max(1, wrapText(text, edit.width - 2 * FREETEXT_PADDING, fontSize, measure).length);
  return (
    <textarea
      ref={ref}
      className="annot-inline-text"
      aria-label={edit.id ? "Edit text box" : "New text box"}
      value={text}
      spellCheck={false}
      wrap="soft"
      style={{
        left: edit.at.x * zoom,
        top: edit.at.y * zoom,
        width: edit.width * zoom,
        height: (lines * fontSize * FREETEXT_LINE_HEIGHT + 2 * FREETEXT_PADDING) * zoom + 2,
        padding: FREETEXT_PADDING * zoom,
        fontSize: fontSize * zoom,
        lineHeight: FREETEXT_LINE_HEIGHT,
        color: cssColor(p.color),
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={finish}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          finish();
        }
      }}
    />
  );
}

function AnnotShape({ a, measure }: { a: Annot; measure?: Measure }) {
  const color = cssColor(a.color);
  switch (a.kind) {
    case "highlight":
      return (
        <g opacity={a.opacity}>
          {a.contents && <title>{a.contents}</title>}
          {(a.quads ?? []).map((q, i) => (
            <polygon key={i} points={pts([q[0], q[1], q[3], q[2]])} fill={color} />
          ))}
        </g>
      );
    case "underline":
    case "strikeout":
      return (
        <g opacity={a.opacity}>
          {a.contents && <title>{a.contents}</title>}
          {(a.quads ?? []).map((q, i) => (
            <polygon key={i} points={pts(lineStrip(q, a.kind as "underline" | "strikeout"))} fill={color} />
          ))}
        </g>
      );
    case "ink":
      return (
        <g opacity={a.opacity} fill="none" stroke={color} strokeWidth={a.strokeWidth ?? 1} strokeLinecap="round" strokeLinejoin="round">
          {(a.paths ?? []).map((p, i) => (
            <polyline key={i} points={pts(p.length === 1 ? [p[0]!, { x: p[0]!.x + 0.01, y: p[0]!.y }] : p)} />
          ))}
        </g>
      );
    case "note": {
      const { x, y, width: w, height: h } = a.rect;
      const ink = cssColor({ r: a.color.r * 0.45, g: a.color.g * 0.45, b: a.color.b * 0.45 });
      return (
        <g opacity={a.opacity}>
          <title>{a.contents}</title>
          <rect x={x + 0.5} y={y + 0.5} width={w - 1} height={h - 1} rx={2} fill={color} stroke={ink} strokeWidth={1} />
          {[1, 2, 3].map((i) => (
            <line key={i} x1={x + w * 0.22} x2={x + w * 0.78} y1={y + (h * (i + 0.5)) / 5} y2={y + (h * (i + 0.5)) / 5} stroke={ink} strokeWidth={1} />
          ))}
        </g>
      );
    }
    case "freetext": {
      const size = a.fontSize ?? 14;
      return (
        <text className="annot-freetext" fill={color} fontSize={size} opacity={a.opacity}>
          {freeTextLines(a, measure ?? ((t, sz) => t.length * sz * 0.55)).map((line, i) => (
            <tspan key={i} x={a.rect.x + FREETEXT_PADDING} y={a.rect.y + FREETEXT_PADDING + size * 0.82 + i * size * FREETEXT_LINE_HEIGHT}>
              {line || " "}
            </tspan>
          ))}
        </text>
      );
    }
  }
}
