import { useEffect, useMemo, useRef, useState } from "react";
import { bookmarkList, type OutlineItem } from "../annotations/outline";
import { cssColor, isTextMarkup, type Annot } from "../annotations/model";
import type { ControllerState, DocumentController } from "../controller/documentController";
import type { PdfDocumentSource, TextRun } from "../pdf/pdfSource";
import { ANNOT_KIND_LABEL, annotSummary, markupSummary, textUnderQuads } from "./sidebarData";

export type SidebarTab = "bookmarks" | "outline" | "annotations" | "markup";

const TABS: { tab: SidebarTab; label: string; title: string }[] = [
  { tab: "bookmarks", label: "Bookmarks", title: "Bookmarks: the PDF's outline entries, by page. Add, rename, move or delete them." },
  { tab: "outline", label: "Outline", title: "The PDF's table of contents" },
  { tab: "annotations", label: "Annotations", title: "Highlights, notes, pen and text boxes saved in the PDF" },
  { tab: "markup", label: "Markup", title: "Pages with Excalidraw markup" },
];

interface Props {
  tab: SidebarTab;
  onTab: (tab: SidebarTab) => void;
  state: ControllerState;
  controller: DocumentController;
  source: PdfDocumentSource;
  currentPage: number;
  /** Scrolls to `page`, optionally to `y` points from its top. */
  onNavigate: (page: number, y?: number) => void;
  /** A bookmark that should start in rename mode (just added with ⌘D or the toolbar). */
  renameRequest: { id: string; nonce: number } | null;
}

/**
 * The document sidebar (Update004): Bookmarks, Outline, Annotations and Excalidraw Markup, one tab at a
 * time. Bookmarks and Outline are two views of the PDF's /Outlines tree; edits are saved into the PDF.
 */
export function Sidebar(p: Props) {
  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="sidebar-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.tab}
            type="button"
            role="tab"
            aria-selected={p.tab === t.tab}
            className={p.tab === t.tab ? "active" : ""}
            title={t.title}
            onClick={() => p.onTab(t.tab)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="sidebar-body" role="tabpanel">
        {p.tab === "bookmarks" && <BookmarksTab {...p} />}
        {p.tab === "outline" && <OutlineTab items={p.state.outline} currentPage={p.currentPage} onNavigate={p.onNavigate} />}
        {p.tab === "annotations" && <AnnotationsTab {...p} />}
        {p.tab === "markup" && <MarkupTab {...p} />}
      </div>
    </aside>
  );
}

// ---- Bookmarks -------------------------------------------------------------------------------------------

function BookmarksTab({ state, controller, currentPage, onNavigate, renameRequest }: Props) {
  const list = useMemo(() => bookmarkList(state.outline), [state.outline]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const editable = state.outlineEditable;
  useEffect(() => {
    if (renameRequest) setRenaming(renameRequest.id);
  }, [renameRequest?.nonce]);

  const add = () => {
    const id = controller.addBookmark(currentPage);
    if (id) setRenaming(id);
  };

  return (
    <>
      <div className="sidebar-actions">
        <button type="button" onClick={add} disabled={!editable} title={editable ? "Bookmark the page you're on (⌘D)" : undefined}>
          + Bookmark page {currentPage}
        </button>
      </div>
      {!editable && <p className="sidebar-note">This PDF can't be edited here, so its bookmarks are read-only.</p>}
      {list.length === 0 ? (
        <p className="sidebar-empty">No bookmarks yet. Bookmarks are saved in the PDF, so other PDF apps show them too.</p>
      ) : (
        <ul className="sidebar-list">
          {list.map((b) => (
            <li key={b.id} className={`sidebar-row${b.page === currentPage ? " current" : ""}`}>
              {renaming === b.id ? (
                <RenameField
                  initial={b.title}
                  onDone={(title) => {
                    if (title !== null) controller.renameBookmark(b.id, title);
                    setRenaming(null);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="row-main"
                  onClick={() => b.page && onNavigate(b.page)}
                  onDoubleClick={() => editable && setRenaming(b.id)}
                  title={b.title}
                >
                  <span className="row-title">{b.title || "Untitled"}</span>
                  <span className="row-page">{b.page}</span>
                </button>
              )}
              {editable && renaming !== b.id && (
                <span className="row-tools">
                  <button type="button" title="Rename" aria-label={`Rename ${b.title}`} onClick={() => setRenaming(b.id)}>
                    ✎
                  </button>
                  <button
                    type="button"
                    title={`Point it at page ${currentPage}`}
                    aria-label={`Move ${b.title} to page ${currentPage}`}
                    disabled={b.page === currentPage}
                    onClick={() => controller.retargetBookmark(b.id, currentPage)}
                  >
                    ⤓
                  </button>
                  <button type="button" title="Delete" aria-label={`Delete ${b.title}`} onClick={() => controller.deleteBookmark(b.id)}>
                    ×
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RenameField({ initial, onDone }: { initial: string; onDone: (title: string | null) => void }) {
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={ref}
      className="rename-field"
      aria-label="Bookmark title"
      defaultValue={initial}
      onBlur={(e) => finish(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") finish(null);
      }}
    />
  );
}

// ---- Outline ---------------------------------------------------------------------------------------------

function OutlineTab({ items, currentPage, onNavigate }: { items: readonly OutlineItem[]; currentPage: number; onNavigate: (page: number) => void }) {
  if (items.length === 0) return <p className="sidebar-empty">This PDF has no outline.</p>;
  return (
    <ul className="sidebar-tree">
      {items.map((it) => (
        <OutlineNode key={it.id} item={it} currentPage={currentPage} onNavigate={onNavigate} />
      ))}
    </ul>
  );
}

function OutlineNode({ item, currentPage, onNavigate }: { item: OutlineItem; currentPage: number; onNavigate: (page: number) => void }) {
  const [open, setOpen] = useState(item.open);
  const hasKids = item.children.length > 0;
  return (
    <li>
      <div className={`tree-row${item.page === currentPage ? " current" : ""}`}>
        {hasKids ? (
          <button type="button" className="disclosure" aria-label={open ? "Collapse" : "Expand"} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "▾" : "▸"}
          </button>
        ) : (
          <span className="disclosure" />
        )}
        <button type="button" className="row-main" disabled={item.page === null} onClick={() => item.page && onNavigate(item.page)} title={item.title}>
          <span className="row-title">{item.title || "Untitled"}</span>
          {item.page !== null && <span className="row-page">{item.page}</span>}
        </button>
      </div>
      {hasKids && open && (
        <ul>
          {item.children.map((c) => (
            <OutlineNode key={c.id} item={c} currentPage={currentPage} onNavigate={onNavigate} />
          ))}
        </ul>
      )}
    </li>
  );
}

// ---- Annotations -----------------------------------------------------------------------------------------

function AnnotationsTab({ state, controller, source, onNavigate }: Props) {
  const all = controller.allAnnotations();
  // Text under highlights / underlines without a comment: read lazily per page, cached per document.
  const runsCache = useRef(new Map<number, TextRun[]>());
  const [, setLoaded] = useState(0);
  useEffect(() => {
    runsCache.current = new Map();
  }, [source]);
  const needPages = [...new Set(all.filter((a) => isTextMarkup(a.kind) && !a.contents.trim()).map((a) => a.page))].filter(
    (pg) => !runsCache.current.has(pg),
  );
  const needKey = needPages.join(",");
  useEffect(() => {
    if (!source.getTextRuns || needPages.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const pg of needPages) {
        const runs = await source.getTextRuns!(pg).catch(() => []);
        if (cancelled) return;
        runsCache.current.set(pg, runs);
      }
      setLoaded((n) => n + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [needKey, source]);

  if (!state.annot.available && all.length === 0) {
    return <p className="sidebar-empty">{state.annot.unavailableReason ?? "Annotations are not available for this PDF."}</p>;
  }
  if (all.length === 0) return <p className="sidebar-empty">No annotations. Use Annotate to highlight, underline, draw or add notes.</p>;

  const byPage = new Map<number, Annot[]>();
  for (const a of all) byPage.set(a.page, [...(byPage.get(a.page) ?? []), a]);
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const select = (a: Annot) => {
    onNavigate(a.page, a.rect.y);
    if (state.mode === "annotate") controller.selectAnnot(a.id);
  };
  return (
    <div>
      {pages.map((pg) => (
        <section key={pg}>
          <h4 className="sidebar-heading">Page {pg}</h4>
          <ul className="sidebar-list">
            {byPage
              .get(pg)!
              .slice()
              .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
              .map((a) => {
                const runs = runsCache.current.get(a.page);
                const marked = isTextMarkup(a.kind) && runs ? textUnderQuads(runs, a.quads ?? []) : undefined;
                const text = annotSummary(a, marked);
                return (
                  <li key={a.id} className={`sidebar-row${state.annot.selectedId === a.id ? " current" : ""}`}>
                    <button
                      type="button"
                      className="row-main annot-row"
                      onClick={() => select(a)}
                      onDoubleClick={() => controller.openAnnotation(a.id)}
                      title="Click to go to it; double-click to select it in Annotate mode"
                    >
                      <span className="annot-swatch" style={{ background: cssColor(a.color) }} />
                      <span className="row-title">
                        <span className="row-kind">{ANNOT_KIND_LABEL[a.kind]}</span>
                        {text && <span className="row-text">{text}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ---- Excalidraw markup -------------------------------------------------------------------------------------

function MarkupTab({ state, controller, onNavigate }: Props) {
  const rows = [];
  for (let pg = 1; pg <= state.pageSizes.length; pg++) {
    const summary = markupSummary(pg, controller.elements(pg));
    if (summary) rows.push(summary);
  }
  if (rows.length === 0) return <p className="sidebar-empty">No Excalidraw markup yet. Use Markup to draw on a page.</p>;
  return (
    <ul className="sidebar-list">
      {rows.map((r) => (
        <li key={r.page} className={`sidebar-row${state.mode === "markup" && state.activePage === r.page ? " current" : ""}`}>
          <button
            type="button"
            className="row-main markup-row"
            onClick={() => onNavigate(r.page)}
            onDoubleClick={() => {
              if (state.readOnly) return;
              onNavigate(r.page);
              if (state.mode === "markup") controller.activatePage(r.page);
              else controller.setMode("markup", r.page);
            }}
            title="Click to go to the page; double-click to edit its markup"
          >
            <span className="row-title">
              <span className="row-kind">Page {r.page}</span>
              <span className="row-text">{r.kinds}</span>
              {r.text && <span className="row-text quote">{r.text}</span>}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
