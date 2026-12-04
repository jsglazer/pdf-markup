import type { Platform } from "../bridge/protocol";
import type { Mode } from "../controller/documentController";

/**
 * Input routing (D3, D4) — pure decisions, so they are testable without a browser.
 *
 * - iPad markup mode: Apple Pencil draws (Excalidraw penMode); finger touches never reach Excalidraw —
 *   they pan the document scroller, and two-finger pinch zooms through the ZoomController.
 * - macOS markup mode: mouse/trackpad draws; scroll wheel scrolls the document; ctrl+wheel (trackpad
 *   pinch) zooms through the ZoomController.
 * - iPad annotate mode: once an Apple Pencil has been used in this session, the same split (Pencil
 *   annotates, fingers scroll and pinch). Without a Pencil (Update004) one finger uses the tool and two
 *   fingers scroll and pinch, so the tools work with a finger alone.
 * - Excalidraw never receives wheel or gesture events, so it can never pan or zoom on its own.
 */

export type PointerRoute = "excalidraw" | "documentPan" | "native" | "fingerTool";

/**
 * - `stylusSeen`: an Apple Pencil has touched the page in this session. Until then, a finger in Annotate
 *   mode on iPad is the tool ("fingerTool": one finger annotates, two fingers scroll and pinch).
 */
export function routePointer(pointerType: string, platform: Platform, mode: Mode, stylusSeen = true): PointerRoute {
  if (mode === "reading") return "native";
  if (pointerType === "touch") {
    if (platform === "macos") return "native";
    if (mode === "annotate" && !stylusSeen) return "fingerTool";
    return "documentPan";
  }
  return "excalidraw";
}

let stylusSeenFlag = false;

/** True once an Apple Pencil (pointerType "pen") has been used in this web view. */
export function stylusSeen(): boolean {
  return stylusSeenFlag;
}

/** Records a pointer type; the first "pen" switches iPad Annotate mode to Pencil-annotates / finger-scrolls. */
export function noteStylus(pointerType: string): void {
  if (pointerType === "pen") stylusSeenFlag = true;
}

/** Test hook. */
export function resetStylusSeen(): void {
  stylusSeenFlag = false;
}

/**
 * Dispatched on window when a second finger lands while the first is annotating: the annotation layer
 * drops the drag in progress (no stray mark) and the two fingers scroll / pinch instead.
 */
export const CANCEL_ANNOT_DRAG_EVENT = "pdfmarkup:cancel-annot-drag";

/** Wheel events over the live layer: ctrl+wheel → our zoom; plain wheel → document scroll. Never Excalidraw. */
export type WheelRoute = "zoom" | "documentScroll";

export function routeWheel(ctrlKey: boolean): WheelRoute {
  return ctrlKey ? "zoom" : "documentScroll";
}

/** Converts a ctrl+wheel deltaY (trackpad pinch on macOS WebKit) to a multiplicative zoom factor. */
export function wheelZoomFactor(deltaY: number): number {
  const clamped = Math.max(-50, Math.min(50, deltaY));
  return Math.exp(-clamped / 100);
}

/** Tracks single-finger pans forwarded to the document scroller. */
export class FingerPan {
  private readonly pointers = new Map<number, { x: number; y: number }>();

  start(id: number, x: number, y: number): void {
    this.pointers.set(id, { x, y });
  }

  /** Returns the scroll delta for this move, or null when it is not a single-finger pan. */
  move(id: number, x: number, y: number): { dx: number; dy: number } | null {
    const prev = this.pointers.get(id);
    if (!prev) return null;
    this.pointers.set(id, { x, y });
    if (this.pointers.size !== 1) return null; // two fingers: the pinch gesture owns this
    return { dx: prev.x - x, dy: prev.y - y };
  }

  /**
   * Two or more fingers: the scroll delta of their centroid for this move (null with a single finger, or
   * when `id` is not tracked).
   */
  moveCentroid(id: number, x: number, y: number): { dx: number; dy: number } | null {
    if (!this.pointers.has(id) || this.pointers.size < 2) {
      if (this.pointers.has(id)) this.pointers.set(id, { x, y });
      return null;
    }
    const before = this.centroid();
    this.pointers.set(id, { x, y });
    const after = this.centroid();
    return { dx: before.x - after.x, dy: before.y - after.y };
  }

  private centroid(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (const p of this.pointers.values()) {
      x += p.x;
      y += p.y;
    }
    return { x: x / this.pointers.size, y: y / this.pointers.size };
  }

  end(id: number): void {
    this.pointers.delete(id);
  }

  get activeCount(): number {
    return this.pointers.size;
  }
}
