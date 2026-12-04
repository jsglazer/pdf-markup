import type { FlushTrigger, Scheduler } from "../sidecar/sceneStore";
import type { Annot } from "./model";

/** Annotation edits are written into the PDF this long after the last change (a full-file rewrite). */
export const ANNOT_SAVE_DEBOUNCE_MS = 1000;
const UNDO_LIMIT = 100;

/** Serializes `annots` into the PDF and hands the bytes to the shell. Resolves true when written. */
export type PersistPdf = (annots: readonly Annot[], trigger: FlushTrigger) => Promise<boolean>;

/**
 * The native annotations of one open document: an immutable list (paint order), undo/redo, and the
 * debounced in-place PDF save. Saves never overlap; edits made while one is running stay dirty and are
 * written by the next.
 */
export class AnnotationStore {
  private list: readonly Annot[];
  private readonly undoStack: (readonly Annot[])[] = [];
  private readonly redoStack: (readonly Annot[])[] = [];
  private revisionValue = 0;
  private savedRevision = 0;
  private timer: unknown = null;
  private inFlight: Promise<boolean> | null = null;
  private failedFlag = false;

  constructor(
    initial: readonly Annot[],
    private readonly persist: PersistPdf,
    private readonly scheduler: Scheduler,
    private readonly onChange: () => void,
  ) {
    this.list = initial;
  }

  get all(): readonly Annot[] {
    return this.list;
  }

  forPage(page: number): Annot[] {
    return this.list.filter((a) => a.page === page);
  }

  get(id: string): Annot | undefined {
    return this.list.find((a) => a.id === id);
  }

  get revision(): number {
    return this.revisionValue;
  }

  get isDirty(): boolean {
    return this.revisionValue !== this.savedRevision;
  }

  /** True after a save failed (until one succeeds). */
  get failed(): boolean {
    return this.failedFlag;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  add(a: Annot): void {
    this.commit([...this.list, a]);
  }

  update(id: string, patch: Partial<Omit<Annot, "id" | "page" | "kind">>): void {
    const cur = this.get(id);
    if (!cur) return;
    this.commit(this.list.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }

  /**
   * Something else saved with the annotations changed (the outline / bookmarks, Update004): schedule the
   * PDF write without touching the annotations or their undo history.
   */
  markChanged(): void {
    this.touch();
  }

  /** Replaces an annotation without a new undo step (e.g. ink strokes merged into the current group). */
  replaceSilently(next: Annot): void {
    this.list = this.list.map((a) => (a.id === next.id ? next : a));
    this.touch();
  }

  remove(id: string): void {
    if (!this.get(id)) return;
    this.commit(this.list.filter((a) => a.id !== id));
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(this.list);
    this.list = prev;
    this.touch();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.list);
    this.list = next;
    this.touch();
    return true;
  }

  /** Writes now if anything changed (mode exit, background, close). Waits for a running save first. */
  async flush(trigger: FlushTrigger): Promise<boolean> {
    this.cancelTimer();
    if (this.inFlight) await this.inFlight;
    if (!this.isDirty) return false;
    const rev = this.revisionValue;
    const run = this.persist(this.list, trigger).catch(() => false);
    this.inFlight = run;
    const ok = await run;
    this.inFlight = null;
    if (ok) this.savedRevision = Math.max(this.savedRevision, rev);
    this.failedFlag = !ok;
    this.onChange();
    return ok;
  }

  dispose(): void {
    this.cancelTimer();
  }

  private commit(next: readonly Annot[]): void {
    this.undoStack.push(this.list);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
    this.list = next;
    this.touch();
  }

  private touch(): void {
    this.revisionValue += 1;
    this.scheduleSave();
    this.onChange();
  }

  private scheduleSave(): void {
    this.cancelTimer();
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      void this.flush("debounce");
    }, ANNOT_SAVE_DEBOUNCE_MS);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
