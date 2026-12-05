import type { Mode } from "../controller/documentController";
import { printedLabel } from "./pageNav";

const MODE_LABEL: Record<Mode, string> = { reading: "Reading", markup: "Markup", annotate: "Annotate" };

/** The app version the native shell injects at document start; absent in the browser harness. */
export function appVersion(win: unknown = typeof window === "undefined" ? undefined : window): string {
  const v = (win as { __PDFMARKUP_VERSION__?: unknown } | undefined)?.__PDFMARKUP_VERSION__;
  return typeof v === "string" && /^\d+(\.\d+)*$/.test(v) ? v : "";
}

/** The bottom info bar (Update007): page and mode on the left, the app version at the right end. */
export function StatusBar(p: { page: number; pageCount: number; mode: Mode; readOnly: boolean; pageLabels?: readonly string[] | null }) {
  const version = appVersion();
  const printed = printedLabel(p.pageLabels, p.page);
  return (
    <footer className="statusbar" role="status">
      <span className="statusbar-page">
        Page {p.page} of {p.pageCount}
        {printed ? ` (printed ${printed})` : ""}
      </span>
      <span className="statusbar-mode">
        {MODE_LABEL[p.mode]}
        {p.readOnly ? " · read-only" : ""}
      </span>
      <span className="statusbar-spacer" />
      {version && (
        <span className="statusbar-version" title="PDF Markup version">
          v{version}
        </span>
      )}
    </footer>
  );
}
