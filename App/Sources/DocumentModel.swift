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
    private(set) var storageMode: StorageMode = .sibling
    private(set) var exportedFile: URL?
    private(set) var sidecarToShare: URL?
    var alertMessage: String?
    /// The web core's mode (the fallback badge shows only in Markup).
    private(set) var webMode: WebMode = .reading
    /// Set while the "save markup next to this PDF?" prompt is up: the folder to suggest (Update003).
    var markupGrantFolder: URL?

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
        do {
            // Coordinated read + SHA-256, both off the main actor: for an online-only Dropbox file this
            // blocks while the File Provider downloads it; the UI shows the loading state meanwhile.
            let loaded = try await PDFLoader.load(pdfURL, io: environment.io)
            let document = DocumentIdentity(pdfURL: pdfURL, fileName: pdfURL.lastPathComponent, sha256: loaded.sha256)
            let primary: SidecarStorageProvider? = if case let .sibling(root) = plan {
                SiblingSidecarStore(root: root, io: environment.io)
            } else {
                nil
            }
            let initialMode: StorageMode = primary == nil ? .fallback : .sibling
            // Native annotations are written into the PDF itself, under the PDF's own security scope and
            // that of the granted root covering it (if any).
            var scopes = [pdfURL]
            if case let .sibling(root) = plan { scopes.append(root) }
            let pdfFile = CoordinatedPDFFile(url: pdfURL, scopes: scopes, io: environment.io)
            let session = DocumentSession(document: document, primary: primary, fallback: environment.fallbackStore, ring: environment.ring, pdfFile: pdfFile)
            storageMode = initialMode

            let webView = MarkupWebViewFactory.make(
                schemeHandler: schemeHandler, transport: transport, navigationDelegate: navigationDelegate, profileCSS: profileCSS
            )
            let pdfURLForWeb = schemeHandler.register(pdf: loaded.data)
            let controller = DocumentBridgeController(
                session: session,
                transport: transport,
                pdfURLForWeb: pdfURLForWeb,
                platform: Self.platform,
                initialStorageMode: initialMode,
                markupNeedsGrant: { if case .needsGrant = plan { true } else { false } }(),
                startInMarkup: startInMarkup
            )
            controller.onMarkupGrantRequested = { [weak self] in
                guard let self, case let .needsGrant(folder) = self.plan else { return }
                self.markupGrantFolder = folder
            }
            controller.onModeChange = { [weak self] mode in self?.webMode = mode }
            controller.onStorageModeChange = { [weak self] mode in self?.storageMode = mode }
            controller.onExportReady = { [weak self] name, bytes in self?.exportReady(fileName: name, bytes: bytes) }
            controller.onExportFailed = { [weak self] message in self?.alertMessage = "Export failed: \(message)" }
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

    // MARK: Markup folder prompt (Update003)

    /// "Not Now": mark up with the on-device sidecar; the prompt does not come back for this document.
    func continueMarkupWithoutGrant() {
        markupGrantFolder = nil
        controller?.continueToMarkup()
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
        schemeHandler.unregisterAll()
        if let exportedFile { environment.exportScratch.remove(exportedFile) }
        if let sidecarToShare { environment.sidecarExportScratch.remove(sidecarToShare) }
    }

    // MARK: D9 export / D1 sidecar export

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

    /// The share sheet / save panel is done with the export: remove the scratch copy.
    func finishedSharingExport() {
        if let exportedFile { environment.exportScratch.remove(exportedFile) }
        exportedFile = nil
    }

    func finishedSharingSidecar() {
        if let sidecarToShare { environment.sidecarExportScratch.remove(sidecarToShare) }
        sidecarToShare = nil
    }

    /// Fallback mode "Export" action: share a copy of the app-container sidecar JSON. The coordinated
    /// read and write run on the session's queue, not the main thread.
    func shareSidecar() {
        guard let session = controller?.session else { return }
        let scratch = environment.sidecarExportScratch
        let io = environment.io
        let name = pdfURL.lastPathComponent + SiblingSidecarStore.suffix
        Task {
            do {
                let target = try scratch.freshFile(named: name)
                if try await session.copyActiveSidecar(to: target, io: io) {
                    sidecarToShare = target
                } else {
                    alertMessage = "There is no markup to export yet."
                }
            } catch {
                alertMessage = "Could not export the sidecar: \(error.localizedDescription)"
            }
        }
    }
}
