# PDF Markup

[![GitHub release](https://img.shields.io/github/v/release/jsglazer/pdf-markup?logo=github)](https://github.com/jsglazer/pdf-markup/releases)
[![Swift 6.0](https://img.shields.io/badge/Swift-6.0-F05138?logo=swift&logoColor=white)](https://swift.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/jsglazer/pdf-markup/blob/main/LICENSE)
[![Made with Claude](https://img.shields.io/badge/Made_with-Claude-D97756?logo=anthropic)](https://claude.ai)
[![Gemini Flash Antigravity](https://img.shields.io/badge/Gemini%20Flash-Antigravity-4f86f7?logo=google-gemini&logoColor=white)](https://github.com/google-gemini)
[![CI](https://github.com/jsglazer/pdf-markup/actions/workflows/ci.yml/badge.svg)](https://github.com/jsglazer/pdf-markup/actions/workflows/ci.yml)
[![CodeQL](https://github.com/jsglazer/pdf-markup/actions/workflows/codeql.yml/badge.svg)](https://github.com/jsglazer/pdf-markup/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/jsglazer/pdf-markup/badge)](https://securityscorecards.dev/viewer/?uri=github.com/jsglazer/pdf-markup)

A personal PDF reader for macOS and iPadOS that lets you mark up slide decks and other PDFs with the full [Excalidraw](https://github.com/excalidraw/excalidraw) toolset: freehand pen (Apple Pencil on iPad), arrows, shapes, text and callouts. Excalidraw markup stays editable. It is saved as a plain JSON sidecar next to the PDF (`deck.pdf` → `deck.pdfmarkup`), so it syncs through Dropbox along with the PDF and never touches the PDF. Separately, **Annotate** mode adds native PDF annotations (highlight, underline, strike-out, pen, sticky notes and text boxes, like PDF Expert), which are saved into the PDF itself so every PDF viewer shows them.

## Features

- Opens PDFs through the system file picker (Files on iPad, the open panel on Mac), including Dropbox files that are online-only. A loading state shows while the File Provider downloads the file. On the Mac, a PDF with no markup yet opens without waiting for Dropbox to look for its sidecar. **File ▸ Open…** (⌘O) and **File ▸ Open Recent** on the Mac and in the iPad keyboard shortcut list.
- **Tabs:** every PDF you open gets its own tab, and opening another never closes the current one. Every open tab stays loaded, so switching is instant and each keeps its page, zoom and mode. Opening a PDF that is already open shows its tab instead of opening it twice. Each tab has a close ×, and its context menu has **Show Side by Side** and **Close Other Tabs**. Drag a tab onto another to reorder them. The **+** at the end of the tab bar opens another PDF or a recent file. **⌘W** (File ▸ Close Tab) closes only the current tab; on the Mac, **⇧⌘W** closes the window, and so does ⌘W once no tab is open. **⌃Tab** and **⌃⇧Tab** go to the next and previous tab. With no tab open, the home screen shows your recent files.
- **Side by side:** **View ▸ Show Side by Side** (⌥⌘S) shows the current tab on the left and the tab you used before it on the right; ⌥⌘S again returns to one document. **View ▸ Show Side by Side With ▸** lets you pick the tab for the right side. Each side has its own toolbar and is a full document view. Click into a side to make it the current one: a thin accent line marks it, and the menu commands and ⌘W act on it. Choosing a tab in the tab bar shows it on the current side.
- One-time folder grant (iPad and iPhone): pick a root folder (for example your Dropbox slides folder) and the app keeps a security-scoped bookmark so it can save sidecars next to any PDF under it. The Mac needs no grant: the sidecar is a sandbox related item of the PDF you opened.
- PDF.js viewer: continuous vertical scroll, pinch/trackpad zoom, page jump, next/previous and a page list. Three fit buttons: **Fit width**, **Fit page** (the whole page showing fits the window, the default when a PDF opens) and **Fit text** (the text column of the page showing fills the window width, so the page margins scroll out of view; a scanned page falls back to Fit width). Only the visible pages plus two on each side are rendered, and no canvas is larger than 4096 px on its longest side.
- **Printed page numbers:** when the PDF labels its pages (for example roman-numbered front matter), the printed number shows next to the real page number in the toolbar ("12 / 300 (x)"), in the page list and in the status bar. You can also type a printed number such as `iv` in the page box to go there; a plain number is always the real page.
- **Navigation keys:** Home or ⌘↑ goes to the top of the file, End or ⌘↓ to the end, and ⌥↑ / ⌥↓ go one page up or down, in every mode.
- Per-page Excalidraw markup aligned to the page at every zoom level. A Markup toggle switches between reading and drawing. Esc switches back to Excalidraw's selection tool once nothing is selected (the first Esc deselects). Only one live Excalidraw editor exists at a time (on the active page); other pages show cached SVG previews.
- **Annotate mode (native PDF annotations):** the **Annotate** button opens a second toolbar row with Select, Highlight, Underline, Strike, Pen, Note and Text, six colours, pen width (1/2/4 pt), text size (10/14/20 pt), Edit text, Delete and Undo/Redo. Keys: ⌫ deletes the selection, ⌘Z / ⇧⌘Z undo and redo, Esc clears a text selection, then deselects (and, with nothing selected, switches to the Select tool), Enter edits a note's or text box's text. Double-clicking a word selects it. With PDF text selected, clicking a colour marks the text in that colour: a highlight under Select, or underline / strike-out if you picked that tool after selecting the text, so select → formatter → colour works. That colour also becomes the tool's colour. Highlights multiply-blend with the page, so the text shows through them under every style profile, including dark profiles that dim the page.
  - Highlight, underline and strike-out: drag across the text. The words are found through a PDF.js text layer and marked one line box at a time. A drag that starts in the margin or between lines snaps to the nearest text. Only away from any text (a scanned page, a figure) does the drag mark a rectangle instead.
  - Pen draws PDF ink annotations. Consecutive strokes of the same colour and width join one annotation. Note places a sticky-note icon with a comment. Text places a Helvetica text box that you type into directly on the page: the text wraps at the box width (220 pt by default, narrower near the right edge of the page), and typed line breaks are kept. Click elsewhere, press Esc or ⌘↩ to finish; an empty box is removed. Drag the handle on a selected box's right edge to change its width and re-wrap it. Clicking a text box with the Text tool, or double-clicking it, edits it in place. Sticky notes keep a pop-up for their comment.
  - These are standard PDF annotations (`/Highlight`, `/Underline`, `/StrikeOut`, `/Ink`, `/Text`, `/FreeText`), each with its own appearance stream, so Preview, PDF Expert, Acrobat and other viewers show them. Annotations of these types made by other apps can be selected, recoloured, edited, moved (notes, text boxes, ink) and deleted. Other annotation types (links, stamps, shapes, form fields) are displayed and left untouched.
  - Saved automatically into the PDF in place: 1 s after the last edit, and immediately when you leave Annotate mode, background the app or close the document. The write is coordinated and atomic. Tags, other extended attributes and the creation date are kept. Before the first save of each session the original is copied to the **PDF Backups** folder (Mac: **File ▸ Show PDF Backups**; iPad: Files ▸ On My iPad ▸ PDF Markup). Copies are removed after 30 days, and originals sooner, oldest first, if they total more than 1 GB. The app refuses to write if the PDF on disk changed after it opened or last wrote it (for example a newer copy synced from another device), and shows a banner with **Save a copy…** instead of overwriting. Whenever a save fails, a copy of the PDF with your annotations is also kept in PDF Backups.
  - Digitally signed PDFs: any save breaks the signature, so Annotate and bookmark editing stay off until you click **Annotate anyway** in the banner.
  - Encrypted PDFs (and PDFs pdf-lib can't parse) open normally for reading and Excalidraw markup; Annotate is disabled and its tooltip says why.
  - iPad: without an Apple Pencil, one finger uses the selected tool and two fingers scroll and pinch-zoom. A second finger landing cancels the stroke you started, and with Select, a finger off any annotation scrolls. Once you use an Apple Pencil, the Pencil annotates and fingers scroll and zoom, as in Markup mode.
- **Bookmarks** are the PDF's standard outline (`/Outlines`, what Acrobat calls Bookmarks and Preview and PDF Expert show as the table of contents), so bookmarks made in other apps show up here, and the ones you add show up there. **+ Bookmark page N** in the sidebar (or ⌘D) adds one for the page you're on and lets you name it. Any entry can be renamed (✎ or double-click), pointed at the current page (⤓) or deleted (×). Deleting an entry moves its sub-entries up instead of removing them. Bookmarks are saved into the PDF together with the annotations, 1 s after the last change. An outline you haven't edited is never rewritten, and each edited entry keeps its own colour, style and link action. For PDFs that can't be written (encrypted ones), and outlines with more than 10,000 entries, the outline is shown read-only.
- **Sidebar:** the **☰** toolbar button opens a left panel (Mac and iPad) with four tabs:
  - **Bookmarks:** every outline entry that goes to a page, in page order, with the editing tools above.
  - **Outline:** the PDF's table of contents as a collapsible tree.
  - **Annotations:** the native annotations, grouped by page, each with its colour, its kind, and its comment or the text a highlight or underline covers. Click to jump to it; double-click to select it in Annotate mode.
  - **Markup:** the pages with Excalidraw markup, with what is on each (drawings, shapes, text, equations) and their text. Click to jump; double-click to edit that page in Markup mode.

  Clicking an entry scrolls to it. On narrow screens the sidebar floats over the page and closes after a jump.
- LaTeX equations: in Markup mode, **∑ Equation** opens a LaTeX box with a live preview (`$…$` delimiters accepted). The equation is placed on the page in the current pen colour; select it and click **Edit ∑**, double-click it, or press Enter to change it. Equations are rendered offline by a bundled MathJax and stored in the sidecar as their LaTeX source, so they stay editable and no image files are stored.
- Markdown text: **¶ Text** opens a Markdown box with a live preview: `#`/`##`/`###` headings, **bold**, *italic*, `code`, inline `$math$`, `-` and `1.` lists (indent 2 spaces to nest) and `>` quotes. Line breaks are kept as typed; lines don't wrap automatically. The note uses the current pen colour and text size. Edit it with **Edit text**, a double-click, or Enter. Like equations, notes are rendered offline by MathJax and stored as their Markdown source.
- Tuned for page markup: pencil (freehand) strokes render at half of Excalidraw's default width, and the text sizes (S/M/L/XL and the default) are 49% of Excalidraw's (two 30% reductions). These are build-time patches to the Excalidraw bundle, and the build fails if they no longer apply.
- iPad: Apple Pencil draws (Excalidraw pen mode) while fingers scroll and zoom the document; Scribble is disabled on the drawing surface.
- Auto-save: edits are debounced for 750 ms and then written with a coordinated, atomic write. Pending edits are also saved immediately when you switch pages, leave markup mode, background the app or close the document. The last 5 sidecar versions per document are kept in Application Support.
- Excalidraw markup is opt-in: documents open in reading mode, with no prompt. On iPad and iPhone, choosing **Markup** for a PDF outside every granted folder opens the folder picker; granting the PDF's folder reopens the PDF directly in Markup. Markup is always saved next to the PDF. Markup that versions before 1.0.11 kept inside the app, or in `deck.pdf.excalidraw.json`, is still read and moves to the new file.
- Flattened export: `<name>-marked.pdf`, with each annotated page's markup rasterized at 3× (about 216 dpi) and drawn over the page with pdf-lib, delivered through the share sheet (iPad) or a save panel (Mac). Native annotations are kept in the export as annotations. Export never changes the original PDF.
- **Print:** the **Print** toolbar button (next to Export) or ⌘P, in any mode, including while drawing in Markup; there is also a **File ▸ Print…** (⌘P) menu item on the Mac and in the iPad keyboard shortcut list. It prints the same flattened PDF as Export, with the Excalidraw markup drawn in and native annotations kept. The PDF is prepared in memory: nothing is written and the original PDF never changes. On iPad and iPhone the system print dialog opens (as a popover on iPad); on the Mac a print sheet opens on the document window, with paper size, orientation, scaling, copies, page range and preview. Mac printouts keep the PDF's own margins: a page the size of the paper prints at 100%, and any other size is scaled to fit the printable area and centred. The sandboxed Mac app carries `com.apple.security.print` so it can reach printers.
- **Find (⌘F):** opens a find bar under the toolbar that searches the text of every page. The search ignores case and spacing, and a phrase matches across line breaks. Every match is highlighted in yellow and the current one in orange, and the bar shows "3 of 17" ("Not found" when nothing matches). Enter or ⌘G goes to the next match and ⇧Enter or ⇧⌘G to the previous one, wrapping round. A new search starts from the page you're on. Esc or **Done** closes the bar. On the Mac, and on iPad with a keyboard, there are also **Edit ▸ Find…, Find Next and Find Previous** menu items. Scanned pages without a text layer have nothing to find.
- **Copy text:** select PDF text in any mode and press ⌘C, or right-click it for **Copy**, **Copy Unwrapped**, **Highlight** and **Underline**. ⌘C and Copy copy the text as laid out on the page. **Copy Unwrapped** (⇧⌘C) takes out the PDF's line breaks, so each paragraph pastes as one line, with a blank line between paragraphs. Paragraph ends are found from the layout: a wider gap between lines, a first-line indent, or a short line ending a sentence. A word split by a hyphen at a line end is joined ("regres-" + "sion" → "regression"); the hyphen stays when the next line starts with a capital or a digit (Fisher-Yates, COVID-19). Soft hyphens are dropped, and text running onto the next page is joined with a space.
- Recent files: the last 20 opened PDFs, on the home screen, in the tab bar's **+** menu and in **File ▸ Open Recent**.
- **Status bar** under the document: the page you're on ("Page 3 of 12", plus the printed number when it differs) and the mode (Reading, Markup or Annotate) on the left, and the app version at the right end.
- Shared style profiles ([DevStyle](https://github.com/jsglazer/devstyle)), the same as devtex, DevNotes and mdview: the toolbar, the area around the pages, the page shadow and the dialogs take their colours and fonts from a DevStyle profile, and dark profiles can dim the drawn pages (`page-filter`). Markup colours and the PDF pages themselves are unchanged.
  - **Mac:** profiles live in the shared folder `~/Library/Group Containers/PWGXN26URQ.com.jsglazer.devstyle/DevStyle/` (App Group `PWGXN26URQ.com.jsglazer.devstyle`), so a style picked in any DevStyle app applies here too, within a moment. **Settings ▸ Style** has the **Follow shared style** switch and one light and one dark profile. **View ▸ Style Profile** lists every profile, light and dark together in one list (custom ones too), with the one showing checked. Picking one shows it in both light and dark mode, and the window takes the profile's appearance.
  - **iPad/iPhone:** there is no shared folder, so the **Style Profile** button on the home screen lists DevStyle's built-in profiles; it is also in the tab bar's **+** menu while documents are open.
- Fully offline. PDF.js, Excalidraw and all fonts are bundled. The page has a strict Content-Security-Policy, the web view blocks every http(s) load with a content rule list, and only `pdfmarkup://` navigations are allowed. (The sandboxed Mac app does carry `network.client`, which WKWebView needs to render at all.)

## Sidecar format (v1)

```json
{
  "schemaVersion": 1,
  "pdf": { "fileName": "deck.pdf", "pageCount": 42, "sha256": "…" },
  "pages": { "3": { "elements": [ … Excalidraw elements … ] } }
}
```

Page keys are 1-based and empty pages are omitted. Coordinates are PDF points at scale 1.0, with the origin at the top-left of the page as displayed. Deleted elements are stripped on save, and `version`/`versionNonce` are kept on every element. A sidecar with a newer `schemaVersion` opens read-only.

## Repository layout

| Path | What it is |
|---|---|
| `Package.swift`, `Sources/PDFMarkupCore` | Swift package: the sidecar store (next to the PDF), print layout, the in-place PDF write for native annotations, `NSFileCoordinator` I/O, bookmarks, recent files, version ring, bridge message types, document session and bridge controller |
| `Tests/PDFMarkupCoreTests` | Swift Testing suite (`swift test`), including the bridge fixtures shared with the web tests |
| `App/` | SwiftUI app with native iOS/iPadOS and macOS targets; `project.yml` is the XcodeGen spec |
| `web/` | Vite + React + TypeScript web core (PDF.js, Excalidraw, pdf-lib, MathJax) with Vitest tests; `web/build/vendorPatches.ts` holds the guarded Excalidraw patches; `web/src/annotations/` reads and writes the native PDF annotations and the outline (bookmarks) with pdf-lib |
| `scripts/embed-web.sh` | Xcode pre-build step that builds `web/` and copies `web/dist` into the app bundle |

## Building

Requirements: Xcode 16 or later (built with Xcode 27.2 and Swift 6.4), Node 20 or later, and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
# Web core
cd web && npm ci && npm test && npm run build

# Swift core
swift test

# App (generates App/PDFMarkup.xcodeproj)
cd App && xcodegen generate
open PDFMarkup.xcodeproj   # schemes: PDFMarkup-iOS, PDFMarkup-macOS
```

Deployment targets are iOS/iPadOS 18.0 and macOS 15.0, and the bundle ID is `com.jsglazer.pdf-markup`. Set your development team in Xcode before running on a device. To work on the web core in a browser, run `npm run dev` in `web/`: a file input in the corner of the page opens a local PDF through an in-memory stand-in for the native shell.

## License

MIT. See [LICENSE](LICENSE).
