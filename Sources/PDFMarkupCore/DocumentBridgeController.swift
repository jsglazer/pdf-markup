import Foundation

/// Native half of the bridge for one open document. Owns the `DocumentSession`, answers `saveScene`
/// with a coordinated write, tracks the web core's dirty state, and implements the D8 flush points
/// (background, close, foreground conflict). Transport-agnostic: tests drive it with
/// `MemoryBridgeTransport`.
///
/// Session I/O runs on the session's own queue, in arrival order (`runInOrder`); the controller only
/// hops back to the main actor to update state and reply. Every flush is bounded by `flushTimeout`, and
/// a failed send or a dead WebContent process releases it at once, so no caller can wait forever.
@MainActor
public final class DocumentBridgeController {
    public static let defaultFlushTimeout: Duration = .seconds(5)
    /// Closing waits longer: it is the last chance to save, and rewriting a large PDF can take a while. A dead page still releases it at once.
    public static let defaultCloseTimeout: Duration = .seconds(20)

    public let session: DocumentSession
    private let transport: BridgeTransport
    private let pdfURLForWeb: String
    private let platform: BridgePlatform
    private let flushTimeout: Duration
    private let closeTimeout: Duration
    private var nextFlush = 1
    private var pendingFlushes: [String: CheckedContinuation<Bool, Never>] = [:]
    private var flushTimeouts: [String: Task<Void, Never>] = [:]
    /// The last queued session operation; each new one waits for it, so I/O keeps message order.
    private var ioTail: Task<Void, Never>?
    private var closeTask: Task<Void, Never>?
    /// The sidecar read started before the page said `ready` (see `prefetchOpen`).
    private var prefetchedOpen: Task<OpenedSidecar, Never>?
    public private(set) var webIsReady = false
    public private(set) var webHasDirtyPages = false
    public private(set) var isClosed = false

    /// Called on main for exports, logs and storage-mode changes; set by the app shell.
    public var onExportReady: ((String, Data) -> Void)?
    public var onExportFailed: ((String) -> Void)?
    /// Print (Update005): the flattened PDF for the system print dialog, or why it could not be made.
    public var onPrintReady: ((String, Data) -> Void)?
    public var onPrintFailed: ((String) -> Void)?
    /// The annotated PDF was written over the original; the shell serves these bytes from now on.
    public var onPDFSaved: ((Data) -> Void)?
    public var onLog: ((BridgeLogLevel, String) -> Void)?
    /// Something the user should know but that does not stop work (e.g. markup recovered from an
    /// earlier version of the PDF).
    public var onNotice: ((String) -> Void)?
    /// The document cannot be used (e.g. bridge protocol mismatch).
    public var onFatalError: ((String) -> Void)?
    /// Markup was chosen for a PDF whose folder is not granted (iOS): the shell opens the folder picker.
    public var onMarkupGrantRequested: (() -> Void)?
    /// The web core changed mode.
    public var onModeChange: ((WebMode) -> Void)?
    /// Whether entering Markup must first grant the PDF's folder (iOS, `.needsGrant`).
    public private(set) var markupNeedsGrant: Bool
    /// A failed sidecar save is reported once per document, not on every retry.
    private var reportedSaveFailure = false
    private let startInMarkup: Bool

    public init(
        session: DocumentSession,
        transport: BridgeTransport,
        pdfURLForWeb: String,
        platform: BridgePlatform,
        markupNeedsGrant: Bool = false,
        startInMarkup: Bool = false,
        flushTimeout: Duration = DocumentBridgeController.defaultFlushTimeout,
        closeTimeout: Duration? = nil
    ) {
        self.closeTimeout = closeTimeout ?? (flushTimeout == Self.defaultFlushTimeout ? Self.defaultCloseTimeout : flushTimeout)
        self.markupNeedsGrant = markupNeedsGrant
        self.startInMarkup = startInMarkup
        self.session = session
        self.transport = transport
        self.pdfURLForWeb = pdfURLForWeb
        self.platform = platform
        self.flushTimeout = flushTimeout
        transport.onReceive = { [weak self] message in self?.handle(message) }
        transport.onSendFailed = { [weak self] message, reason in self?.sendFailed(message, reason: reason) }
    }

    /// Starts reading the sidecar now, while WebKit is still loading the page, so the page's `ready` is answered without waiting for the file (Update007: the "Waiting for document…" step). Optional; call once, before the page loads. Opening twice is harmless (the first `ready` uses this read).
    public func prefetchOpen() {
        guard prefetchedOpen == nil, !webIsReady, !isClosed else { return }
        let started = ContinuousClock.now
        prefetchedOpen = runInOrder { [weak self] session in
            let opened = await session.open()
            self?.onLog?(.info, "sidecar read before the page was ready, in \(Self.milliseconds(since: started)) ms")
            return opened
        }
    }

    static func milliseconds(since start: ContinuousClock.Instant) -> Int {
        let d = ContinuousClock.now - start
        return Int(d.components.seconds * 1000 + d.components.attoseconds / 1_000_000_000_000_000)
    }

    // MARK: Ordered session I/O

    /// Runs `work` after every previously queued operation. The session calls inside it execute on the
    /// session's queue; the rest of `work` runs on the main actor.
    @discardableResult
    private func runInOrder<T: Sendable>(_ work: @escaping @MainActor (DocumentSession) async -> T) -> Task<T, Never> {
        let previous = ioTail
        let session = session
        let task = Task { @MainActor in
            await previous?.value
            return await work(session)
        }
        ioTail = Task { _ = await task.value }
        return task
    }

    /// Waits until every queued session operation has finished.
    public func drainIO() async {
        while let tail = ioTail {
            await tail.value
            if ioTail == tail { ioTail = nil }
        }
    }

    /// `drainIO()`, bounded: true when the queue emptied within `limit`.
    private func waitForIO(atMost limit: Duration) async -> Bool {
        let gate = OnceGate()
        return await withCheckedContinuation { continuation in
            Task { @MainActor [weak self] in
                await self?.drainIO()
                if gate.open() { continuation.resume(returning: true) }
            }
            Task { @MainActor in
                try? await Task.sleep(for: limit)
                if gate.open() { continuation.resume(returning: false) }
            }
        }
    }

    // MARK: Web → native

    private func handle(_ message: WebToNativeMessage) {
        switch message {
        case let .ready(protocolVersion):
            guard !isClosed else { return }
            guard protocolVersion == BridgeProtocol.version else {
                webIsReady = false
                let text = "The embedded web core speaks bridge protocol v\(protocolVersion), "
                    + "but this app expects v\(BridgeProtocol.version). Reinstall the app."
                onLog?(.error, text)
                onFatalError?(text)
                return
            }
            webIsReady = true
            // The first `ready` takes the sidecar read already under way; a later one (a reload after the WebContent process died) reads it again from disk.
            let prefetch = prefetchedOpen
            prefetchedOpen = nil
            let readyAt = ContinuousClock.now
            runInOrder { [weak self] session in
                let opened = if let prefetch { await prefetch.value } else { await session.open() }
                guard let self, !self.isClosed else { return }
                if opened.movedFromAppStorage {
                    self.onLog?(.info, "moved this PDF's markup from app storage to the sidecar next to it")
                }
                if opened.recoveredFromEarlierPDFVersion {
                    self.onNotice?("This PDF changed since it was last marked up. The markup saved for the earlier version was loaded; check that it still lines up.")
                }
                let current = await session.currentDocument
                self.transport.send(.openDocument(
                    pdfURL: self.pdfURLForWeb,
                    fileName: current.fileName,
                    sha256: current.sha256,
                    sidecarJSON: opened.sidecarJSON,
                    platform: self.platform,
                    storageMode: .sibling
                ))
                self.transport.send(.markupAccess(needsGrant: self.markupNeedsGrant, startInMarkup: self.startInMarkup))
                self.onLog?(.info, "page ready; document sent \(Self.milliseconds(since: readyAt)) ms later")
            }
        case let .saveScene(requestId, sidecarJSON):
            runInOrder { [weak self] session in
                let outcome = await session.save(sidecarJSON)
                guard let self else { return }
                if !outcome.ok, !self.reportedSaveFailure {
                    self.reportedSaveFailure = true
                    self.onNotice?("Markup could not be saved next to the PDF: \(outcome.error ?? "unknown error"). It stays on screen and is saved again on the next change.")
                }
                if outcome.ok { self.reportedSaveFailure = false }
                self.transport.send(.saveResult(requestId: requestId, ok: outcome.ok, storageMode: .sibling, error: outcome.error))
            }
        case let .savePdf(requestId, pdfBase64):
            guard let data = Data(base64Encoded: pdfBase64) else {
                transport.send(.pdfSaveResult(requestId: requestId, ok: false, error: "the annotated PDF was not valid base64"))
                return
            }
            runInOrder { [weak self] session in
                let outcome = await session.savePDF(data)
                guard let self else { return }
                if outcome.ok { self.onPDFSaved?(data) } else { self.onLog?(.error, "PDF save failed: \(outcome.error ?? "unknown")") }
                self.transport.send(.pdfSaveResult(requestId: requestId, ok: outcome.ok, error: outcome.error))
            }
        case let .dirtyChanged(dirty):
            webHasDirtyPages = dirty
        case let .flushComplete(requestId, saved):
            resolveFlush(requestId, saved: saved)
        case let .exportReady(fileName, pdfBase64):
            if let data = Data(base64Encoded: pdfBase64) {
                onExportReady?(fileName, data)
            } else {
                onExportFailed?("export payload was not valid base64")
            }
        case let .exportFailed(message):
            onExportFailed?(message)
        case let .printReady(fileName, pdfBase64):
            if let data = Data(base64Encoded: pdfBase64) {
                onPrintReady?(fileName, data)
            } else {
                onPrintFailed?("print payload was not valid base64")
            }
        case let .printFailed(message):
            onPrintFailed?(message)
        case .requestMarkupGrant:
            if markupNeedsGrant { onMarkupGrantRequested?() } else { transport.send(.enterMarkup) }
        case let .modeChanged(mode):
            onModeChange?(mode)
        case let .log(level, message):
            onLog?(level, message)
        }
    }

    private func sendFailed(_ message: NativeToWebMessage, reason: String) {
        onLog?(.error, "bridge send failed: \(reason)")
        if case let .flushRequest(requestId, _) = message {
            resolveFlush(requestId, saved: false)
        }
    }

    // MARK: Flushes

    /// Asks the web core to save any dirty pages now and waits for its `flushComplete` — at most
    /// `flushTimeout` (`closeTimeout` when closing). Returns false when the web is not ready, the send fails, the WebContent process
    /// dies, or the timeout passes. The shell wraps this in a background task on iOS (D8).
    public func requestFlush(_ reason: FlushReason) async -> Bool {
        guard webIsReady else { return false }
        let requestId = "flush-\(nextFlush)"
        nextFlush += 1
        let timeout = reason == .close ? closeTimeout : flushTimeout
        return await withCheckedContinuation { continuation in
            pendingFlushes[requestId] = continuation
            flushTimeouts[requestId] = Task { [weak self] in
                try? await Task.sleep(for: timeout)
                guard !Task.isCancelled, let self else { return }
                if self.pendingFlushes[requestId] != nil {
                    self.onLog?(.warn, "flush \(requestId) (\(reason.rawValue)) timed out")
                    self.resolveFlush(requestId, saved: false)
                }
            }
            // Ordered behind queued session work (e.g. the open that answers `ready`), so the web never
            // sees a flushRequest before its openDocument. The timeout above bounds the whole wait.
            runInOrder { [weak self] _ in
                guard let self, self.pendingFlushes[requestId] != nil else { return }
                self.transport.send(.flushRequest(requestId: requestId, reason: reason))
            }
        }
    }

    private func resolveFlush(_ requestId: String, saved: Bool) {
        flushTimeouts.removeValue(forKey: requestId)?.cancel()
        pendingFlushes.removeValue(forKey: requestId)?.resume(returning: saved)
    }

    /// Resolves every outstanding flush (e.g. the web view went away) so no caller waits forever.
    public func abandonPendingFlushes() {
        for id in Array(pendingFlushes.keys) { resolveFlush(id, saved: false) }
    }

    public var hasPendingFlushes: Bool { !pendingFlushes.isEmpty }

    /// WebKit killed the content process: the page is gone, so nothing it held can be flushed. Releases
    /// every waiting flush and marks the web not ready; the next `ready` (after the shell reloads the
    /// page) re-opens the sidecar from disk.
    public func webContentDidTerminate() {
        webIsReady = false
        webHasDirtyPages = false
        abandonPendingFlushes()
    }

    /// D8 foreground rule.
    @discardableResult
    public func handleForeground() async -> ReconcileAction {
        guard webIsReady else { return .upToDate }
        let dirty = webHasDirtyPages
        let action = await runInOrder { session in await session.reconcileOnForeground(hasDirtyPages: dirty) }.value
        switch action {
        case .upToDate:
            break
        case let .reload(sidecarJSON):
            transport.send(.reloadScene(sidecarJSON: sidecarJSON))
        case .overwriteAfterBackup:
            _ = await requestFlush(.conflict)
        }
        return action
    }

    /// Flushes (bounded) and snapshots the final state; call before the document view is torn down.
    /// Always finishes, even when the page is dead, and is safe to call more than once.
    public func close() async {
        if let closeTask { return await closeTask.value }
        let task = Task { @MainActor [self] in
            _ = await requestFlush(.close)
            isClosed = true
            abandonPendingFlushes()
            webIsReady = false
            // Let queued saves finish, but never hold the close (or a macOS quit) hostage to a File
            // Provider that stalls: past the limit the snapshot is queued behind them instead.
            if await waitForIO(atMost: closeTimeout) {
                await session.close()
            } else {
                onLog?(.warn, "sidecar I/O still running at close; the history snapshot is queued behind it")
                runInOrder { session in await session.close() }
            }
        }
        closeTask = task
        await task.value
    }

    public func requestExport() {
        transport.send(.requestExport)
    }

    /// Print (Update005): ask the web core for the flattened PDF; it answers `printReady` / `printFailed`.
    public func requestPrint() {
        guard webIsReady, !isClosed else { return }
        transport.send(.requestPrint)
    }

    /// Find (Update006): Edit ▸ Find… / Find Next / Find Previous, forwarded to the web core's find bar.
    public func requestFind(_ action: FindAction) {
        guard webIsReady, !isClosed else { return }
        transport.send(.find(action: action))
    }
}

/// Lets exactly one of several racing tasks resume a continuation.
@MainActor
private final class OnceGate {
    private var opened = false

    func open() -> Bool {
        guard !opened else { return false }
        opened = true
        return true
    }
}
