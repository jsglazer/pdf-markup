import DevStyleKit
import Foundation
import Observation
import os
import PDFMarkupCore
import WebKit

/// One open document: loads the PDF, wires the core `DocumentBridgeController` to the WKWebView, and
/// runs the D8 flush points (background, foreground, close) and the D9 export hand-off.
@MainActor
@Observable
final class DocumentModel {
    enum Phase: Equatable {
        case loading
        case ready
        case failed(String)
    }

    /// Documents that must flush before a macOS quit completes (see `AppDelegate`).
    static let openDocuments = CloseRegistry()

    let pdfURL: URL
    private(set) var phase: Phase = .loading
    private(set) var exportedFile: URL?
    /// Print (Update005): the web core is flattening the document, or the print dialog is open.
    private(set) var isPrinting = false
    var alertMessage: String?
    /// iOS: Markup was chosen for a PDF whose folder is not granted; the screen opens the folder picker.
    @ObservationIgnored var onMarkupNeedsFolder: (() -> Void)?
    /// The user clicked or tapped into this document (Update007: the focused pane of a side-by-side pair).
    @ObservationIgnored var onFocus: (() -> Void)?

    @ObservationIgnored private let environment: AppEnvironment
    @ObservationIgnored private let plan: SidecarAccessPlan
    @ObservationIgnored private let startInMarkup: Bool
    @ObservationIgnored private let schemeHandler: AppSchemeHandler
    @ObservationIgnored private let transport = WebViewBridgeTransport()
    @ObservationIgnored private let navigationDelegate = LocalOnlyNavigationDelegate()
    @ObservationIgnored private var reloadBudget = ReloadBudget()
    @ObservationIgnored private var isClosed = false
    @ObservationIgnored private(set) var controller: DocumentBridgeController?
    @ObservationIgnored private(set) var webView: WKWebView?
    /// The DevStyle profile showing (set by the screen before `load()` and whenever it changes).
    @ObservationIgnored private var profileCSS = ""

    init(pdfURL: URL, plan: SidecarAccessPlan, startInMarkup: Bool = false, environment: AppEnvironment) {
        self.pdfURL = pdfURL
        self.plan = plan
        self.startInMarkup = startInMarkup
        self.environment = environment
        let webRoot = Bundle.main.url(forResource: "web", withExtension: nil) ?? Bundle.main.bundleURL.appendingPathComponent("web")
        schemeHandler = AppSchemeHandler(webRoot: webRoot)
    }

    var displayName: String { pdfURL.lastPathComponent }

    /// Show another DevStyle profile (a new pick, a light/dark switch, an edited profile file).
    func setProfileCSS(_ css: String) {
        guard css != profileCSS else { return }
        profileCSS = css
        if let webView { DSWebInjector.apply(css: css, to: webView) }
    }

    func load() async {
        guard controller == nil, !isClosed else { return }
        AppLog.document.info("opening a document")
        do {
            // Coordinated read + SHA-256, both off the main actor: for an online-only Dropbox file this
            // blocks while the File Provider downloads it; the UI shows the loading state meanwhile.
            let loaded = try await PDFLoader.load(pdfURL, io: environment.io)
            let document = DocumentIdentity(pdfURL: pdfURL, fileName: pdfURL.lastPathComponent, sha256: loaded.sha256)
            // Both the sidecar (`deck.pdfmarkup` next to the PDF) and native annotations (written into the
            // PDF itself) are reached under the PDF's own security scope and that of the granted root
            // covering it, if any. On macOS the sidecar is a sandbox related item of the PDF.
            var scopes = [pdfURL]
            if case let .sibling(root) = plan { scopes.append(root) }
            let store: SidecarStorageProvider? = switch plan {
            case .sibling, .relatedItem:
                SiblingSidecarStore(scopes: scopes, relatedItem: SidecarAccessPlanner.platformAllowsRelatedItems, io: environment.io)
            case .needsGrant:
                nil
            }
            let pdfFile = CoordinatedPDFFile(url: pdfURL, scopes: scopes, io: environment.io)
            let session = DocumentSession(document: document, store: store, legacy: environment.legacySidecars, ring: environment.ring, pdfFile: pdfFile, backups: environment.backups)

            let webView = MarkupWebViewFactory.make(
                schemeHandler: schemeHandler, transport: transport, navigationDelegate: navigationDelegate, profileCSS: profileCSS,
                onFocus: { [weak self] in self?.onFocus?() }
            )
            AppLog.document.info("PDF read and hashed (\(loaded.data.count, privacy: .public) bytes)")
            let pdfURLForWeb = schemeHandler.register(pdf: loaded.data)
            let controller = DocumentBridgeController(
                session: session,
                transport: transport,
                pdfURLForWeb: pdfURLForWeb,
                platform: Self.platform,
                markupNeedsGrant: { if case .needsGrant = plan { true } else { false } }(),
                startInMarkup: startInMarkup
            )
            controller.onMarkupGrantRequested = { [weak self] in self?.onMarkupNeedsFolder?() }
            controller.onExportReady = { [weak self] name, bytes in self?.exportReady(fileName: name, bytes: bytes) }
            controller.onExportFailed = { [weak self] message in self?.alertMessage = "Export failed: \(message)" }
            controller.onPrintReady = { [weak self] name, bytes in self?.printReady(fileName: name, bytes: bytes) }
            controller.onPrintFailed = { [weak self] message in
                self?.isPrinting = false
                self?.alertMessage = "Could not print: \(message)"
            }
            controller.onNotice = { [weak self] message in self?.alertMessage = message }
            controller.onPDFSaved = { [weak self] bytes in self?.schemeHandler.replace(pdfAt: pdfURLForWeb, with: bytes) }
            controller.onFatalError = { [weak self] message in self?.phase = .failed(message) }
            controller.onLog = { level, message in
                switch level {
                case .info: AppLog.web.info("\(message, privacy: .public)")
                case .warn: AppLog.web.warning("\(message, privacy: .public)")
                case .error: AppLog.web.error("\(message, privacy: .public)")
                }
            }
            transport.onDecodeError = { message in AppLog.bridge.error("\(message, privacy: .public)") }
            navigationDelegate.onWebContentTerminated = { [weak self] in self?.webContentTerminated() }
            self.controller = controller
            self.webView = webView
            Self.openDocuments.register(self) { [weak self] in await self?.close() }
            // Read the sidecar while WebKit loads the page, so the page's `ready` is answered at once instead of showing "Waiting for document…" for the length of the read (Update007).
            controller.prefetchOpen()
            await MarkupWebViewFactory.load(webView)
            if phase == .loading { phase = .ready }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    static var platform: BridgePlatform {
        #if os(iOS)
        .ios
        #else
        .macos
        #endif
    }

    /// WebKit killed the content process (memory pressure on iPad, or a crash): release every waiting
    /// flush, then reload the page; its `ready` re-opens the sidecar from disk. Strokes still inside the
    /// web core's 750 ms debounce died with the process. A page that keeps dying ends in an error.
    private func webContentTerminated() {
        AppLog.document.error("web content process terminated")
        controller?.webContentDidTerminate()
        guard !isClosed, let webView else { return }
        guard reloadBudget.shouldReload() else {
            phase = .failed("The document view stopped responding repeatedly. Close the document and open it again.")
            return
        }
        webView.load(URLRequest(url: AppSchemeHandler.indexURL))
    }

    // MARK: D8 flush points

    func didEnterBackground() async {
        _ = await controller?.requestFlush(.background)
    }

    func didBecomeActive() async {
        await controller?.handleForeground()
    }

    /// Bounded: the controller's flush times out if the page never answers, so the scheme handler and
    /// the ring snapshot are always released / taken. Safe to call more than once.
    func close() async {
        isClosed = true
        Self.openDocuments.unregister(self)
        await controller?.close()
        if let copy = await controller?.session.unsavedCopy { await UnsavedCopyAlert.show(copy, of: displayName) }
        schemeHandler.unregisterAll()
        if let exportedFile { environment.exportScratch.remove(exportedFile) }
    }

    // MARK: D9 export

    func requestExport() {
        controller?.requestExport()
    }

    private func exportReady(fileName: String, bytes: Data) {
        do {
            // The name comes from the web core: reduced to one safe path component inside tmp/Exports.
            let url = try environment.exportScratch.freshFile(named: ExportFileName.sanitized(fileName))
            try bytes.write(to: url, options: .atomic)
            exportedFile = url
        } catch {
            alertMessage = "Could not prepare the export: \(error.localizedDescription)"
        }
    }

    // MARK: Print (Update005)

    /// File ▸ Print… (⌘P on Mac). The web core's own Print button and ⌘P ask for `printReady` directly;
    /// both paths end in `printReady`, and a request while one is under way is ignored.
    func requestPrint() {
        guard phase == .ready, !isPrinting else { return }
        controller?.requestPrint()
    }

    /// Edit ▸ Find… / Find Next / Find Previous (Update006): the web core's find bar does the searching.
    /// The web view takes keyboard focus first, so typing goes into the find field the web core focuses.
    func requestFind(_ action: FindAction) {
        guard phase == .ready else { return }
        focusWebView()
        controller?.requestFind(action)
    }

    /// Gives this document's web view the keyboard focus (a tab was chosen in the tab bar, Update007).
    func focusWebView() {
        guard let webView, webView.window != nil else { return }
        #if os(macOS)
        if webView.window?.firstResponder !== webView { webView.window?.makeFirstResponder(webView) }
        #else
        if !webView.isFirstResponder { webView.becomeFirstResponder() }
        #endif
    }

    /// The flattened PDF (markup drawn in, native annotations kept) goes to the system print dialog.
    /// Printed from memory: no file is written and the original PDF is never touched.
    private func printReady(fileName: String, bytes: Data) {
        guard !isPrinting, !isClosed else { return }
        isPrinting = true
        let jobName = ExportFileName.sanitized(fileName)
        DocumentPrinter.present(bytes, jobName: jobName, from: webView) { [weak self] error in
            self?.isPrinting = false
            if let error { self?.alertMessage = "Could not print: \(error)" }
        }
    }

    /// The share sheet / save panel is done with the export: remove the scratch copy.
    func finishedSharingExport() {
        if let exportedFile { environment.exportScratch.remove(exportedFile) }
        exportedFile = nil
    }
}
