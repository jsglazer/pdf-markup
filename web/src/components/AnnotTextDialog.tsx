import { useEffect, useRef, useState } from "react";
import type { AnnotTextEdit } from "../controller/documentController";

interface Props {
  edit: AnnotTextEdit;
  onSubmit: (text: string) => void;
  onCancel: () => void;
  onDelete: (() => void) | null;
}

/** Text entry for a sticky note's comment (Annotate mode). Text boxes are edited in place on the page instead. */
export function AnnotTextDialog({ edit, onSubmit, onCancel, onDelete }: Props) {
  const [text, setText] = useState(edit.text);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const isNote = edit.kind === "note";

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const title = isNote ? (edit.id ? "Edit note" : "New note") : edit.id ? "Edit text box" : "New text box";

  return (
    <div className="eq-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="eq-dialog" role="dialog" aria-label={title}>
        <div className="eq-title">{title}</div>
        <textarea
          ref={inputRef}
          className="eq-input annot-text-input"
          value={text}
          placeholder={isNote ? "Comment" : "Text (line breaks are kept)"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onCancel();
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onSubmit(text);
          }}
        />
        <div className="eq-actions">
          <span className="eq-hint">Saved into the PDF. ⌘↩ to finish.</span>
          {onDelete && (
            <button type="button" onClick={onDelete}>
              Delete
            </button>
          )}
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={() => onSubmit(text)} disabled={!isNote && !text.trim() && !edit.id}>
            {edit.id ? "Save" : "Add"}
          </button>
        </div>
      </div>
    </div>
  );
}
