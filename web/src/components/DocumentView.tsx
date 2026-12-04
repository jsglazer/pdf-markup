import type { PointerEvent as ReactPointerEvent } from "react";
import { LiveMarkupLayer } from "../excalidraw/adapter";
import type { EquationRenderer } from "../equations/equation";
import type { AnnotState, DocumentController, LiveEditorHandle, SelectedRich } from "../controller/documentController";
import { AnnotationLayer } from "./AnnotationLayer";
import type { PdfDocumentSource } from "../pdf/pdfSource";
import type { SidecarElement } from "../sidecar/schema";
import type { DocumentLayout } from "../virtualization/layout";
import type { Mode } from "../controller/documentController";
import { PdfPageCanvas } from "./PdfPageCanvas";
import { selectWordAt, startTextSelectionDrag } from "./textSelection";
import type { PreviewCache } from "./previewCache";
import { StaticOverlay } from "./StaticOverlay";
import { SearchLayer, type SearchHighlights } from "./FindBar";

/**
 * The ONE place that decides which page may host a live Excalidraw instance (D5):
 * reading mode → none; markup mode → exactly the active page. Every page in the list loop compares its
 * number against this single value, so at most one LiveMarkupLayer can ever mount.
 */
export function selectLivePage(mode: Mode, activePage: number | null): number | null {
  return mode === "markup" ? activePage : null;
}

export interface DocumentViewProps {
  source: PdfDocumentSource;
  layout: DocumentLayout;
  /** Inclusive render window from renderWindow(); pages outside it are not in the DOM at all (D12). */
  range: { first: number; last: number } | null;
  mode: Mode;
  activePage: number | null;
  readOnly: boolean;
  penMode: boolean;
  sceneEpoch: number;
  devicePixelRatio: number;
  previewCache: PreviewCache;
  elementsFor: (page: number) => readonly SidecarElement[];
  revisionFor: (page: number) => number;
  onElementsChange: (page: number, elements: readonly unknown[]) => void;
  /** Pencil-down (or mouse-down on macOS) on a non-live page in markup mode moves the live instance there. */
  onActivatePage: (page: number) => void;
  equations: EquationRenderer;
  onLiveEditor?: (handle: LiveEditorHandle | null) => void;
  onSelectedRichChange?: (selection: SelectedRich | null) => void;
  onEditRichRequest?: () => void;
  /** Native PDF annotations; absent in tests that only cover Excalidraw markup. */
  annotations?: { controller: DocumentController; state: AnnotState };
  /** Find (Update006): the matches to draw, and the current one. */
  search?: SearchHighlights | null;
}

export function DocumentView(props: DocumentViewProps) {
  const { layout, range, mode, activePage, previewCache } = props;
  const zoom = layout.scale;
  const livePage = selectLivePage(mode, activePage);
  const slots = range ? layout.slots.slice(range.first - 1, range.last) : [];

  return (
    <div
      className="page-stack"
      data-testid="page-stack"
      style={{ width: layout.contentWidth, height: layout.contentHeight }}
    >
      {slots.map((slot) => {
        const isLive = slot.page === livePage; // guard: only the single selected page may mount Excalidraw
        const onPointerDown =
          mode === "markup" && !isLive
            ? (e: ReactPointerEvent) => {
                if (e.pointerType === "pen" || e.pointerType === "mouse") props.onActivatePage(slot.page);
              }
            : undefined;
        const sizePt = props.source.pageSizes[slot.page - 1];
        if (!sizePt) return null;
        return (
          <div
            key={slot.page}
            className="page"
            data-page={slot.page}
            style={{ top: slot.top, left: slot.left, width: slot.width, height: slot.height }}
            onPointerDown={onPointerDown}
            onPointerDownCapture={(e) => {
              // Markup mode: ⌥-drag selects PDF text instead of drawing (Excalidraw never sees the press).
              if (mode !== "markup" || !e.altKey || e.pointerType === "touch" || e.button !== 0) return;
              e.stopPropagation();
              e.preventDefault();
              startTextSelectionDrag(e.nativeEvent);
            }}
            onDoubleClickCapture={(e) => {
              const ctl = props.annotations?.controller;
              if (!ctl || (mode !== "reading" && !(mode === "markup" && e.altKey))) return;
              const r = e.currentTarget.getBoundingClientRect();
              const at = { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
              const slop = 8 / zoom;
              const hit = ctl.annotationAt(slot.page, at, slop);
              if (hit) {
                // Double-click an annotation (⌥ in Markup): Annotate mode with it selected.
                e.stopPropagation();
                e.preventDefault();
                window.getSelection()?.removeAllRanges();
                ctl.openAnnotation(hit.id);
              } else if (mode === "reading" && ctl.markupElementAt(slot.page, at, slop)) {
                window.getSelection()?.removeAllRanges();
                ctl.setMode("markup", slot.page); // double-click Excalidraw markup: Markup on that page
              } else if (mode === "reading") {
                selectWordAt(e.clientX, e.clientY);
              }
            }}
          >
            <PdfPageCanvas
              source={props.source}
              page={slot.page}
              sizePt={sizePt}
              zoom={zoom}
              devicePixelRatio={props.devicePixelRatio}
              highlights={
                props.annotations
                  ? props.annotations.controller
                      .annotationsFor(slot.page)
                      .filter((a) => a.kind === "highlight")
                      .map((a) => ({ quads: a.quads ?? [], color: a.color, opacity: a.opacity }))
                  : undefined
              }
            />
            {props.search?.byPage.has(slot.page) && (
              <SearchLayer
                rects={props.search.byPage.get(slot.page)!}
                current={props.search.current?.page === slot.page ? props.search.current.rects : null}
                width={sizePt.width}
                height={sizePt.height}
              />
            )}
            {props.annotations && (
              <AnnotationLayer
                controller={props.annotations.controller}
                source={props.source}
                page={slot.page}
                sizePt={sizePt}
                zoom={zoom}
                mode={mode}
                annot={props.annotations.state}
              />
            )}
            {isLive ? (
              <LiveMarkupLayer
                key={`live-${slot.page}-${props.sceneEpoch}`}
                page={slot.page}
                initialElements={props.elementsFor(slot.page)}
                zoom={zoom}
                penMode={props.penMode}
                readOnly={props.readOnly}
                onElementsChange={props.onElementsChange}
                equations={props.equations}
                onLiveEditor={props.onLiveEditor}
                onSelectedRichChange={props.onSelectedRichChange}
                onEditRichRequest={props.onEditRichRequest}
              />
            ) : (
              <StaticOverlay
                page={slot.page}
                revision={props.revisionFor(slot.page)}
                elements={props.elementsFor(slot.page)}
                zoom={zoom}
                cache={previewCache}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
