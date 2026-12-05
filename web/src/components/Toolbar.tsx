import { useEffect, useState } from "react";
import type { Mode } from "../controller/documentController";
import type { ZoomKind } from "./DocumentScroller";
import { pageForInput, printedLabel } from "./pageNav";

interface Props {
  /** The sidebar (Update004) toggle. */
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  fileName: string;
  mode: Mode;
  readOnly: boolean;
  currentPage: number;
  pageCount: number;
  /** Printed page numbers from the PDF's page labels (Update009), or null. */
  pageLabels: readonly string[] | null;
  exporting: boolean;
  /** Print (Update005): the flattened PDF is being prepared for the print dialog. */
  printing: boolean;
  onToggleMode: () => void;
  /** Annotate mode (native PDF annotations). `annotateDisabledReason` non-null → button disabled. */
  onToggleAnnotate: () => void;
  annotateDisabledReason: string | null;
  onGoTo: (page: number) => void;
  onZoom: (kind: ZoomKind) => void;
  onExport: () => void;
  onPrint: () => void;
  /** null = hidden (not in markup mode). `editing` = kind of the selected equation / note, if any. */
  rich: { editing: "equation" | "markdown" | null; enabled: boolean } | null;
  onRich: (kind: "equation" | "markdown") => void;
}

export function Toolbar(p: Props) {
  const [pageInput, setPageInput] = useState(String(p.currentPage));
  useEffect(() => setPageInput(String(p.currentPage)), [p.currentPage]);
  const printed = printedLabel(p.pageLabels, p.currentPage);

  return (
    <div className="toolbar" role="toolbar">
      <button
        type="button"
        className={p.sidebarOpen ? "active" : ""}
        onClick={p.onToggleSidebar}
        aria-pressed={p.sidebarOpen}
        aria-label="Sidebar"
        title="Sidebar: bookmarks, outline, annotations and markup"
      >
        ☰
      </button>
      <span className="title" title={p.fileName}>
        {p.fileName}
      </span>
      <button type="button" onClick={() => p.onGoTo(p.currentPage - 1)} disabled={p.currentPage <= 1} aria-label="Previous page">
        ‹
      </button>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const n = pageForInput(pageInput, p.pageLabels, p.pageCount);
          if (n !== null) p.onGoTo(n);
          else setPageInput(String(p.currentPage));
        }}
      >
        <input
          className="page-input"
          inputMode="numeric"
          value={pageInput}
          onChange={(e) => setPageInput(e.target.value)}
          aria-label="Page number"
          title="Page number (or a printed page number such as iv)"
        />
        <span className="page-count">/ {p.pageCount}</span>
        {printed && (
          <span className="page-label" title={`Printed page number ${printed}`}>
            ({printed})
          </span>
        )}
      </form>
      <select
        className="page-list"
        aria-label="Page list"
        value={p.currentPage}
        onChange={(e) => p.onGoTo(Number(e.target.value))}
      >
        {Array.from({ length: p.pageCount }, (_, i) => (
          <option key={i + 1} value={i + 1}>
            Page {i + 1}
            {printedLabel(p.pageLabels, i + 1) ? ` (${printedLabel(p.pageLabels, i + 1)})` : ""}
          </option>
        ))}
      </select>
      <button type="button" onClick={() => p.onGoTo(p.currentPage + 1)} disabled={p.currentPage >= p.pageCount} aria-label="Next page">
        ›
      </button>
      <span className="spacer" />
      <button type="button" onClick={() => p.onZoom("out")} aria-label="Zoom out">
        −
      </button>
      <button type="button" onClick={() => p.onZoom("fit")} title="Fit the page width to the window">
        Fit width
      </button>
      <button type="button" onClick={() => p.onZoom("fitPage")} title="Fit the whole page in the window">
        Fit page
      </button>
      <button type="button" onClick={() => p.onZoom("fitText")} title="Fit the width of the text (not the page borders) to the window">
        Fit text
      </button>
      <button type="button" onClick={() => p.onZoom("in")} aria-label="Zoom in">
        +
      </button>
      {p.rich && (
        <>
          <button
            type="button"
            onClick={() => p.onRich("markdown")}
            disabled={!p.rich.enabled}
            title={p.rich.editing === "markdown" ? "Edit the selected text" : "Insert Markdown text"}
          >
            {p.rich.editing === "markdown" ? "Edit text" : "¶ Text"}
          </button>
          <button
            type="button"
            onClick={() => p.onRich("equation")}
            disabled={!p.rich.enabled}
            title={p.rich.editing === "equation" ? "Edit the selected equation" : "Insert a LaTeX equation"}
          >
            {p.rich.editing === "equation" ? "Edit ∑" : "∑ Equation"}
          </button>
        </>
      )}
      <button
        type="button"
        className={p.mode === "annotate" ? "active" : ""}
        onClick={p.onToggleAnnotate}
        disabled={p.annotateDisabledReason !== null}
        aria-pressed={p.mode === "annotate"}
        title={p.annotateDisabledReason ?? "Highlight, underline, strike, pen, notes and text boxes saved into the PDF itself"}
      >
        {p.mode === "annotate" ? "Done" : "Annotate"}
      </button>
      <button
        type="button"
        title="Excalidraw markup, saved in a sidecar next to the PDF"
        className={p.mode === "markup" ? "active" : ""}
        onClick={p.onToggleMode}
        disabled={p.readOnly}
        aria-pressed={p.mode === "markup"}
      >
        {p.mode === "markup" ? "Done" : "Markup"}
      </button>
      <button type="button" onClick={p.onExport} disabled={p.exporting || p.printing}>
        {p.exporting ? "Exporting…" : "Export"}
      </button>
      <button
        type="button"
        onClick={p.onPrint}
        disabled={p.exporting || p.printing}
        title="Print the document with its markup and annotations (⌘P)"
      >
        {p.printing ? "Preparing…" : "Print"}
      </button>
    </div>
  );
}
