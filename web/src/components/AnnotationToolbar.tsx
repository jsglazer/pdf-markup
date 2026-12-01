import { cssColor, FREETEXT_SIZES, INK_WIDTHS, PALETTE, sameColor, type AnnotKind } from "../annotations/model";
import type { AnnotState, AnnotTool } from "../controller/documentController";

interface Props {
  annot: AnnotState;
  /** Kind of the selected annotation, if any (its colour / size controls show). */
  selectedKind: AnnotKind | null;
  onTool: (tool: AnnotTool) => void;
  onColor: (color: (typeof PALETTE)[number]["color"]) => void;
  onInkWidth: (w: number) => void;
  onTextSize: (s: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onDelete: () => void;
  onEditText: () => void;
}

const TOOLS: { tool: AnnotTool; label: string; title: string }[] = [
  { tool: "select", label: "↖ Select", title: "Select, move, recolour or delete annotations" },
  { tool: "highlight", label: "Highlight", title: "Highlight text (drag across it)" },
  { tool: "underline", label: "U̲nderline", title: "Underline text" },
  { tool: "strikeout", label: "S̶trike", title: "Strike through text" },
  { tool: "ink", label: "✎ Pen", title: "Freehand pen, saved as a PDF ink annotation" },
  { tool: "note", label: "▤ Note", title: "Sticky note: click where it goes" },
  { tool: "freetext", label: "T Text", title: "Text box: click where it goes" },
];

/** Second toolbar row in Annotate mode: tools, colours, pen width / text size, undo, delete. */
export function AnnotationToolbar(p: Props) {
  const { annot, selectedKind } = p;
  const colorKind: AnnotKind | null = selectedKind ?? (annot.tool === "select" ? null : annot.tool);
  const current = colorKind ? annot.colors[colorKind] : null;
  const showWidth = selectedKind === "ink" || (!selectedKind && annot.tool === "ink");
  const showSize = selectedKind === "freetext" || (!selectedKind && annot.tool === "freetext");

  return (
    <div className="toolbar annot-toolbar" role="toolbar" aria-label="Annotation tools">
      {TOOLS.map((t) => (
        <button
          key={t.tool}
          type="button"
          title={t.title}
          className={annot.tool === t.tool ? "active" : ""}
          aria-pressed={annot.tool === t.tool}
          onClick={() => p.onTool(t.tool)}
        >
          {t.label}
        </button>
      ))}
      <span className="annot-sep" />
      {PALETTE.map((c) => (
        <button
          key={c.name}
          type="button"
          className={`swatch${current && sameColor(current, c.color) ? " active" : ""}`}
          title={c.name}
          aria-label={c.name}
          disabled={!colorKind}
          style={{ ["--swatch" as string]: cssColor(c.color) }}
          onClick={() => p.onColor(c.color)}
        />
      ))}
      {showWidth && (
        <select aria-label="Pen width" value={annot.inkWidth} onChange={(e) => p.onInkWidth(Number(e.target.value))}>
          {INK_WIDTHS.map((w) => (
            <option key={w} value={w}>
              {w} pt
            </option>
          ))}
        </select>
      )}
      {showSize && (
        <select aria-label="Text size" value={annot.textSize} onChange={(e) => p.onTextSize(Number(e.target.value))}>
          {FREETEXT_SIZES.map((s) => (
            <option key={s} value={s}>
              {s} pt
            </option>
          ))}
        </select>
      )}
      <span className="spacer" />
      {(selectedKind === "note" || selectedKind === "freetext") && (
        <button type="button" onClick={p.onEditText}>
          Edit text
        </button>
      )}
      <button type="button" onClick={p.onDelete} disabled={!selectedKind} title="Delete the selected annotation (⌫)">
        Delete
      </button>
      <button type="button" onClick={p.onUndo} disabled={!annot.canUndo} title="Undo (⌘Z)" aria-label="Undo">
        ↶
      </button>
      <button type="button" onClick={p.onRedo} disabled={!annot.canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
        ↷
      </button>
    </div>
  );
}
