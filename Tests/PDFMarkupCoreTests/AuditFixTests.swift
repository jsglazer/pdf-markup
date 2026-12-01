import Foundation
import Testing
@testable import PDFMarkupCore

// Regression tests for the findings of audit 20261111 (v1.0.4 at a0c4325), one suite per area.

/// Records whether each coordinated call ran on the main thread.
final class ThreadRecordingIO: FileCoordinating, @unchecked Sendable {
    private let lock = NSLock()
    private let real = CoordinatedFileIO()
    private var _onMain: [Bool] = []

    var callsOnMainThread: Int { lock.withLock { _onMain.filter { $0 }.count } }
    var callCount: Int { lock.withLock { _onMain.count } }

    private func record() { lock.withLock { _onMain.append(Thread.isMainThread) } }

    func coordinatedRead(at url: URL) throws -> Data? { record(); return try real.coordinatedRead(at: url) }
    func coordinatedWrite(_ data: Data, to url: URL, createParentDirectories: Bool) throws {
        record(); try real.coordinatedWrite(data, to: url, createParentDirectories: createParentDirectories)
    }
    func coordinatedDelete(at url: URL) throws { record(); try real.coordinatedDelete(at: url) }
    func coordinatedList(directory: URL) throws -> [URL] { record(); return try real.coordinatedList(directory: directory) }
}

@MainActor
struct ControllerFixture {
    let tmp: TempDir
    let pdf: URL
    let dirs: AppDirectories
    let ring: SidecarVersionRing
    let transport = MemoryBridgeTransport()
    let controller: DocumentBridgeController

    init(flushTimeout: Duration = .seconds(60), io: FileCoordinating = CoordinatedFileIO(), sha: String = "s1") throws {
        tmp = try TempDir()
        let root = try tmp.dir("Root")
        pdf = try tmp.file("Root/deck.pdf")
        dirs = AppDirectories(applicationSupport: tmp.url.appendingPathComponent("AppSupport"))
        ring = SidecarVersionRing(directory: dirs.sidecarHistory, io: io)
        let session = DocumentSession(
            document: identity(pdf, sha: sha),
            primary: SiblingSidecarStore(root: root, io: io),
            fallback: AppContainerSidecarStore(directory: dirs.sidecars, io: io),
            ring: ring
        )
        controller = DocumentBridgeController(session: session, transport: transport, pdfURLForWeb: "pdfmarkup://app/__document__/t.pdf", platform: .macos, flushTimeout: flushTimeout)
    }

    var sidecarText: String? { try? String(contentsOf: SiblingSidecarStore.sidecarURL(forPDF: pdf), encoding: .utf8) }

    func openDocumentCount() -> Int {
        transport.sent.filter { if case .openDocument = $0 { return true } else { return false } }.count
    }
}

@MainActor
@Suite("Audit: bounded flushes, send failures and close (Medium)")
struct FlushLifecycleTests {
    @Test func aFlushTheWebNeverAnswersTimesOut() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(50))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        let started = ContinuousClock.now
        #expect(await fixture.controller.requestFlush(.background) == false)
        #expect(ContinuousClock.now - started < .seconds(5))
        #expect(!fixture.controller.hasPendingFlushes)
    }

    @Test func aFailedSendReleasesTheFlushImmediately() async throws {
        let fixture = try ControllerFixture(flushTimeout: .seconds(60))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        fixture.transport.failSends = true
        let started = ContinuousClock.now
        #expect(await fixture.controller.requestFlush(.close) == false)
        #expect(ContinuousClock.now - started < .seconds(5)) // not the 60 s timeout
        #expect(!fixture.controller.hasPendingFlushes)
    }

    @Test func closeFinishesAndSnapshotsEvenWhenThePageIsDead() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(50))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        fixture.transport.receiveFromWeb(.saveScene(requestId: "save-1", sidecarJSON: "final"))
        // The page dies here: the close flush is never answered.
        await fixture.controller.close()
        #expect(fixture.controller.isClosed)
        #expect(!fixture.controller.webIsReady)
        // With a 50 ms limit, close may queue the snapshot behind the save instead of waiting (by design).
        await fixture.controller.drainIO()
        #expect(fixture.sidecarText == "final")
        #expect(try fixture.ring.versions(for: "s1").map { String(decoding: $0, as: UTF8.self) }.last == "final")
        await fixture.controller.close() // idempotent
    }

    @Test func concurrentClosesShareOneFlush() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(50))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        async let a: Void = fixture.controller.close()
        async let b: Void = fixture.controller.close()
        _ = await (a, b)
        let flushes = fixture.transport.sent.filter { if case .flushRequest = $0 { return true } else { return false } }
        #expect(flushes.count == 1)
    }

    @Test func aReadyAfterCloseDoesNotReopen() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(20))
        await fixture.controller.close()
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 0)
    }

    @Test func abandonReleasesAWaitingFlush() async throws {
        let fixture = try ControllerFixture()
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        async let saved = fixture.controller.requestFlush(.background)
        for _ in 0..<1000 { if fixture.controller.hasPendingFlushes { break }; try? await Task.sleep(for: .milliseconds(1)) }
        fixture.controller.abandonPendingFlushes()
        #expect(await saved == false)
    }
}

@MainActor
@Suite("Audit: WebContent process termination (Medium)")
struct WebContentTerminationTests {
    @Test func terminationReleasesFlushesAndTheNextReadyReopensFromDisk() async throws {
        let fixture = try ControllerFixture()
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        fixture.transport.receiveFromWeb(.saveScene(requestId: "save-1", sidecarJSON: "kept"))
        fixture.transport.receiveFromWeb(.dirtyChanged(dirty: true))
        await fixture.controller.drainIO()

        async let saved = fixture.controller.requestFlush(.background)
        for _ in 0..<1000 { if fixture.controller.hasPendingFlushes { break }; try? await Task.sleep(for: .milliseconds(1)) }
        fixture.controller.webContentDidTerminate()
        #expect(await saved == false)
        #expect(!fixture.controller.webIsReady)
        #expect(!fixture.controller.webHasDirtyPages)
        #expect(await fixture.controller.requestFlush(.close) == false) // no wait on a dead page

        // The shell reloads the page; its ready re-opens the sidecar saved before the crash.
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 2)
        if case let .openDocument(_, _, _, sidecarJSON, _, _) = fixture.transport.sent.last(where: { if case .openDocument = $0 { true } else { false } }) {
            #expect(sidecarJSON == "kept")
        } else {
            Issue.record("expected openDocument after reload")
        }
    }

    @Test func reloadBudgetStopsAReloadLoop() {
        var budget = ReloadBudget(limit: 3, window: 60)
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        let answers = [0.0, 1, 2, 3, 200].map { budget.shouldReload(at: t0.addingTimeInterval($0)) }
        // Three reloads allowed in the window, the fourth refused; outside the window it recovers.
        #expect(answers == [true, true, true, false, true])
    }
}

@MainActor
@Suite("Audit: session I/O off the main thread, in order (Medium)")
struct SessionIsolationTests {
    @Test func noCoordinatedFileCallRunsOnTheMainThread() async throws {
        let io = ThreadRecordingIO()
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(50), io: io)
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        fixture.transport.receiveFromWeb(.saveScene(requestId: "save-1", sidecarJSON: "a"))
        await fixture.controller.drainIO()
        try Data("theirs".utf8).write(to: SiblingSidecarStore.sidecarURL(forPDF: fixture.pdf))
        _ = await fixture.controller.handleForeground()
        await fixture.controller.close()
        #expect(io.callCount > 3)
        #expect(io.callsOnMainThread == 0)
    }

    @Test func savesAreWrittenAndAcknowledgedInArrivalOrder() async throws {
        let fixture = try ControllerFixture()
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        for i in 1...20 { fixture.transport.receiveFromWeb(.saveScene(requestId: "save-\(i)", sidecarJSON: "v\(i)")) }
        await fixture.controller.drainIO()
        let acks: [String] = fixture.transport.sent.compactMap { if case let .saveResult(id, _, _, _) = $0 { return id } else { return nil } }
        #expect(acks == (1...20).map { "save-\($0)" })
        #expect(fixture.sidecarText == "v20")
    }

    @Test func aFlushRequestNeverOvertakesTheOpenDocumentReply() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(100))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        _ = await fixture.controller.requestFlush(.background) // no drain in between
        let kinds = fixture.transport.sent.map { message -> String in
            switch message {
            case .openDocument: "open"
            case .markupAccess: "access"
            case .flushRequest: "flush"
            default: "other"
            }
        }
        #expect(kinds == ["open", "access", "flush"])
    }

    @Test func sidecarExportCopiesOnTheSessionQueue() async throws {
        let io = ThreadRecordingIO()
        let tmp = try TempDir()
        let pdf = try tmp.file("deck.pdf")
        let fallback = AppContainerSidecarStore(directory: tmp.url.appendingPathComponent("Sidecars"), io: io)
        let session = DocumentSession(document: identity(pdf, sha: "ab"), primary: nil, fallback: fallback,
                                      ring: SidecarVersionRing(directory: tmp.url.appendingPathComponent("H"), io: io))
        let target = tmp.url.appendingPathComponent("Share/deck.pdf.excalidraw.json")
        #expect(try await session.copyActiveSidecar(to: target, io: io) == false) // nothing yet
        _ = await session.save("markup")
        #expect(try await session.copyActiveSidecar(to: target, io: io))
        #expect(try String(contentsOf: target, encoding: .utf8) == "markup")
        #expect(io.callsOnMainThread == 0)
    }
}

@MainActor
@Suite("Audit: bridge protocol version and capability token (Low)")
struct BridgeHardeningTests {
    @Test func aMismatchedProtocolVersionFailsLoudlyAndDoesNotOpen() async throws {
        let fixture = try ControllerFixture()
        var fatal: String?
        fixture.controller.onFatalError = { fatal = $0 }
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version + 1))
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 0)
        #expect(!fixture.controller.webIsReady)
        #expect(fatal?.contains("protocol") == true)
    }

    @Test func messagesNeedTheRightCapabilityToken() throws {
        let token = BridgeCapability.makeToken()
        let good = #"{"type":"dirtyChanged","dirty":true,"bridgeToken":"\#(token)"}"#
        #expect(try BridgeCapability.open(good, expectedToken: token) == .dirtyChanged(dirty: true))
        #expect(throws: BridgeCapability.Rejection.missingToken) {
            try BridgeCapability.open(#"{"type":"saveScene","requestId":"x","sidecarJSON":"evil"}"#, expectedToken: token)
        }
        #expect(throws: BridgeCapability.Rejection.missingToken) {
            try BridgeCapability.open(#"{"type":"dirtyChanged","dirty":true,"bridgeToken":null}"#, expectedToken: token)
        }
        #expect(throws: BridgeCapability.Rejection.wrongToken) {
            try BridgeCapability.open(#"{"type":"dirtyChanged","dirty":true,"bridgeToken":"00"}"#, expectedToken: token)
        }
        #expect(throws: BridgeCapability.Rejection.wrongToken) {
            try BridgeCapability.open(#"{"type":"dirtyChanged","dirty":true,"bridgeToken":""}"#, expectedToken: "")
        }
    }

    @Test func tokensAreRandomHexAndTheScriptCannotBeSplicedInto() {
        let a = BridgeCapability.makeToken(), b = BridgeCapability.makeToken()
        #expect(a.count == 64 && a.allSatisfy(\.isHexDigit))
        #expect(a != b)
        let script = BridgeCapability.injectionScript(token: #"ab"); alert(1); ""#)
        #expect(!script.contains("alert"))
        #expect(script.contains(#"value: "abae1""#)) // only the hex digits survive
        #expect(script.contains(BridgeCapability.windowProperty))
    }
}

@Suite("Audit: export filename and scratch folders (Low)")
struct ExportFileTests {
    @Test func exportNamesAreReducedToOneSafeComponent() {
        #expect(ExportFileName.sanitized("deck-marked.pdf") == "deck-marked.pdf")
        #expect(ExportFileName.sanitized("../../x.pdf") == "x.pdf")
        #expect(ExportFileName.sanitized("/etc/passwd") == "passwd")
        #expect(ExportFileName.sanitized(#"..\..\win.pdf"#) == "win.pdf")
        #expect(ExportFileName.sanitized("a/b/") == "b")
        #expect(ExportFileName.sanitized("") == ExportFileName.fallback)
        #expect(ExportFileName.sanitized(".") == ExportFileName.fallback)
        #expect(ExportFileName.sanitized("..") == ExportFileName.fallback)
        #expect(ExportFileName.sanitized("x/..") == ExportFileName.fallback)
        #expect(ExportFileName.sanitized(".hidden.pdf") == "hidden.pdf")
        #expect(ExportFileName.sanitized("na\u{0}me.pdf") == "name.pdf")
        #expect(!ExportFileName.sanitized(String(repeating: "a", count: 500)).isEmpty)
    }

    @Test func scratchFolderKeepsOnlyTheLatestExportAndRemovesOnlyItsOwnFiles() throws {
        let tmp = try TempDir()
        let scratch = ScratchFolder(parent: tmp.url, name: "Exports")
        let first = try scratch.freshFile(named: "one.pdf")
        try Data("1".utf8).write(to: first)
        let second = try scratch.freshFile(named: "../two.pdf")
        #expect(second.lastPathComponent == "two.pdf")
        #expect(PathContainment.isURL(second, inside: scratch.url))
        #expect(!FileManager.default.fileExists(atPath: first.path)) // previous export cleaned
        try Data("2".utf8).write(to: second)

        let outside = try tmp.file("keep.pdf")
        scratch.remove(outside)
        #expect(FileManager.default.fileExists(atPath: outside.path))
        scratch.remove(second)
        #expect(!FileManager.default.fileExists(atPath: second.path))
        scratch.clear()
        #expect(!FileManager.default.fileExists(atPath: scratch.url.path))
    }

    @Test func pdfLoaderReturnsTheBytesAndTheirHash() async throws {
        let tmp = try TempDir()
        let bytes = Data("%PDF-1.7 hello".utf8)
        let pdf = try tmp.file("deck.pdf", contents: bytes)
        let loaded = try await PDFLoader.load(pdf, io: CoordinatedFileIO())
        #expect(loaded.data == bytes)
        #expect(loaded.sha256 == PDFFingerprint.sha256Hex(of: bytes))
    }
}

@Suite("Audit: scheme-handler path resolution (Low, test coverage)")
struct WebBundleRouteTests {
    let root = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("web-root-\(UUID().uuidString)", isDirectory: true)

    @Test func servesFilesInsideTheWebFolder() {
        #expect(WebBundleRoute.resolve(urlPath: "/", webRoot: root) == .file(root.appendingPathComponent("index.html").standardizedFileURL))
        #expect(WebBundleRoute.resolve(urlPath: "", webRoot: root) == .file(root.appendingPathComponent("index.html").standardizedFileURL))
        #expect(WebBundleRoute.resolve(urlPath: "/assets/app.js", webRoot: root) == .file(root.appendingPathComponent("assets/app.js").standardizedFileURL))
        #expect(WebBundleRoute.resolve(urlPath: "/assets/../index.html", webRoot: root) == .file(root.appendingPathComponent("index.html").standardizedFileURL))
    }

    @Test func refusesEveryEscape() {
        for path in ["/../secret", "/assets/../../secret", "/..", "//../etc/passwd", "/a/../../.."] {
            #expect(WebBundleRoute.resolve(urlPath: path, webRoot: root) == .notFound, "\(path)")
        }
        // A sibling folder whose name starts with the root's name is not inside it.
        let sibling = "/../" + root.lastPathComponent + "-evil/x.js"
        #expect(WebBundleRoute.resolve(urlPath: sibling, webRoot: root) == .notFound)
    }

    @Test func documentTokensAreStrict() {
        let token = UUID().uuidString.lowercased()
        #expect(WebBundleRoute.resolve(urlPath: "/__document__/\(token).pdf", webRoot: root) == .document(token: token))
        #expect(WebBundleRoute.resolve(urlPath: "/__document__/\(token)", webRoot: root) == .notFound)
        #expect(WebBundleRoute.resolve(urlPath: "/__document__/../index.html.pdf", webRoot: root) == .notFound)
        #expect(WebBundleRoute.resolve(urlPath: "/__document__/.pdf", webRoot: root) == .notFound)
    }
}

@Suite("Audit: fallback sidecars survive a changed PDF (Low)")
struct EarlierVersionTests {
    @Test func aChangedPDFOpensWithTheEarlierMarkupAndSavesUnderTheNewHash() async throws {
        let tmp = try TempDir()
        let io = CoordinatedFileIO()
        let pdf = try tmp.file("Slides/deck.pdf")
        let fallback = AppContainerSidecarStore(directory: tmp.url.appendingPathComponent("Sidecars"), io: io)
        let ring = SidecarVersionRing(directory: tmp.url.appendingPathComponent("History"), io: io)

        let v1 = DocumentSession(document: identity(pdf, sha: "aaaa"), primary: nil, fallback: fallback, ring: ring)
        _ = await v1.open()
        _ = await v1.save("markup-v1")

        // Dropbox replaced the PDF: same path, new bytes.
        let v2 = DocumentSession(document: identity(pdf, sha: "bbbb"), primary: nil, fallback: fallback, ring: ring)
        let opened = await v2.open()
        #expect(opened == OpenedSidecar(sidecarJSON: "markup-v1", storageMode: .fallback, recoveredFromEarlierPDFVersion: true))
        _ = await v2.save("markup-v2")
        #expect(try fallback.readSidecar(for: identity(pdf, sha: "bbbb")) == Data("markup-v2".utf8))
        #expect(try fallback.readSidecar(for: identity(pdf, sha: "aaaa")) == Data("markup-v1".utf8)) // not destroyed

        // Next open of the new version: its own sidecar, no recovery notice.
        let again = DocumentSession(document: identity(pdf, sha: "bbbb"), primary: nil, fallback: fallback, ring: ring)
        #expect(await again.open() == OpenedSidecar(sidecarJSON: "markup-v2", storageMode: .fallback))
    }

    @Test func aDifferentPathDoesNotPickUpAnotherDocumentsMarkup() async throws {
        let tmp = try TempDir()
        let io = CoordinatedFileIO()
        let fallback = AppContainerSidecarStore(directory: tmp.url.appendingPathComponent("Sidecars"), io: io)
        try fallback.writeSidecar(Data("other".utf8), for: identity(try tmp.file("a.pdf"), sha: "aaaa"))
        #expect(try fallback.readSidecarFromEarlierPDFVersion(for: identity(try tmp.file("b.pdf"), sha: "bbbb")) == nil)
    }

    @Test func aTamperedIndexPointerIsIgnored() throws {
        let tmp = try TempDir()
        let io = CoordinatedFileIO()
        let pdf = try tmp.file("deck.pdf")
        let fallback = AppContainerSidecarStore(directory: tmp.url.appendingPathComponent("Sidecars"), io: io)
        let doc = identity(pdf, sha: "bbbb")
        try io.coordinatedWrite(Data("../../etc/passwd".utf8), to: fallback.pathIndexURL(for: doc), createParentDirectories: true)
        #expect(try fallback.readSidecarFromEarlierPDFVersion(for: doc) == nil)
    }
}

@Suite("Audit: unbounded on-disk growth (Low)")
struct RingPruneTests {
    @Test func unusedHistoryFoldersArePrunedAndOpenOrRecentOnesKept() throws {
        let tmp = try TempDir()
        let ring = SidecarVersionRing(directory: tmp.url.appendingPathComponent("SidecarHistory"), io: CoordinatedFileIO())
        for sha in ["old", "openNow", "recent"] { try ring.push(Data(sha.utf8), for: sha) }
        let now = Date()
        let longAgo = now.addingTimeInterval(-200 * 24 * 60 * 60)
        for sha in ["old", "openNow"] {
            try FileManager.default.setAttributes([.modificationDate: longAgo], ofItemAtPath: ring.directory.appendingPathComponent(sha).path)
        }
        let removed = try ring.pruneDocuments(unusedFor: SidecarVersionRing.defaultRetention, now: now, keeping: ["openNow"])
        #expect(removed == ["old"])
        #expect(try ring.versions(for: "old").isEmpty)
        #expect(try ring.versions(for: "openNow").count == 1)
        #expect(try ring.versions(for: "recent").count == 1)
    }

    @Test func reopeningAnUnchangedDocumentCountsAsUse() throws {
        let tmp = try TempDir()
        let ring = SidecarVersionRing(directory: tmp.url.appendingPathComponent("SidecarHistory"), io: CoordinatedFileIO())
        try ring.push(Data("same".utf8), for: "doc")
        let folder = ring.directory.appendingPathComponent("doc").path
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-200 * 24 * 60 * 60)], ofItemAtPath: folder)
        #expect(try ring.push(Data("same".utf8), for: "doc") == false) // identical: no new entry…
        #expect(try ring.pruneDocuments(unusedFor: SidecarVersionRing.defaultRetention).isEmpty) // …but marked used
    }

    @Test func pruningAMissingHistoryFolderIsANoOp() throws {
        let tmp = try TempDir()
        let ring = SidecarVersionRing(directory: tmp.url.appendingPathComponent("absent"), io: CoordinatedFileIO())
        #expect(try ring.pruneDocuments(unusedFor: 0).isEmpty)
    }
}

@Suite("Audit: coordinatedList not-found check (Low)")
struct NoSuchFileTests {
    @Test func onlyCocoaNoSuchFileErrorsCountAsMissing() {
        #expect(CoordinatedFileIO.isNoSuchFile(NSError(domain: NSCocoaErrorDomain, code: CocoaError.fileNoSuchFile.rawValue)))
        #expect(CoordinatedFileIO.isNoSuchFile(NSError(domain: NSCocoaErrorDomain, code: CocoaError.fileReadNoSuchFile.rawValue)))
        #expect(!CoordinatedFileIO.isNoSuchFile(NSError(domain: NSPOSIXErrorDomain, code: 4)))
        #expect(!CoordinatedFileIO.isNoSuchFile(NSError(domain: "com.example.provider", code: 260)))
        #expect(!CoordinatedFileIO.isNoSuchFile(NSError(domain: NSCocoaErrorDomain, code: CocoaError.fileReadNoPermission.rawValue)))
    }
}

@MainActor
@Suite("Audit: macOS quit waits for open documents (Low)")
struct CloseRegistryTests {
    final class Owner {}

    @Test func closeAllAwaitsEveryRegisteredDocument() async {
        let registry = CloseRegistry()
        let docA = Owner(), docB = Owner(), docC = Owner()
        var closed: [String] = []
        registry.register(docA) { try? await Task.sleep(for: .milliseconds(20)); closed.append("a") }
        registry.register(docB) { closed.append("b") }
        registry.register(docC) { closed.append("c") }
        registry.unregister(docC) // closed by the user before quitting
        registry.register(docB) { closed.append("b2") } // re-registering replaces
        #expect(registry.count == 2)
        await registry.closeAll()
        #expect(closed == ["a", "b2"])
        #expect(registry.isEmpty)
    }

    @Test func quitWithADeadPageStillCompletes() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(50))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        let registry = CloseRegistry()
        let owner = Owner()
        let controller = fixture.controller
        registry.register(owner) { await controller.close() }
        await registry.closeAll()
        #expect(controller.isClosed)
    }
}

@MainActor
@Suite("Audit: LibraryModel D2 grant / decline / relink flow (Low, test coverage)")
struct LibraryModelTests {
    let tmp: TempDir
    let defaults = TestDefaults()
    let codec = FakeBookmarkCodec()
    let roots: RootFolderStore
    let library: LibraryModel

    init() throws {
        tmp = try TempDir()
        roots = RootFolderStore(defaults: defaults.defaults, codec: codec)
        library = LibraryModel(roots: roots, recents: RecentFilesStore(defaults: defaults.defaults, codec: codec))
    }

    @Test func aPDFInsideAGrantedRootOpensInSiblingMode() throws {
        let root = try tmp.dir("Dropbox/Slides")
        let pdf = try tmp.file("Dropbox/Slides/week1.pdf")
        try roots.addRoot(root)
        library.refresh()
        library.open(pdf)
        guard case .sibling = library.openDocument?.plan else { Issue.record("expected sibling plan"); return }
        #expect(library.recentFiles.map(\.url.lastPathComponent) == ["week1.pdf"])
    }

    @Test func aPDFOutsideEveryRootOpensAtOnceAndDefersTheFolderQuestion() throws {
        let pdf = try tmp.file("Elsewhere/deck.pdf")
        library.open(pdf)
        // Update003: no prompt on open; the document asks when Markup is first chosen.
        guard case let .needsGrant(folder) = library.openDocument?.plan else { Issue.record("expected needsGrant plan"); return }
        #expect(folder.lastPathComponent == "Elsewhere")
        #expect(library.openDocument?.startInMarkup == false)
        // "Not Now" from the Markup prompt is remembered for the launch: reopening is plain fallback.
        library.declineGrant(for: pdf)
        #expect(library.hasDeclinedGrant(for: pdf))
        library.openDocument = nil
        library.open(pdf)
        #expect(library.openDocument?.plan == .fallback)
    }

    @Test func grantingTheFolderFromTheMarkupPromptReopensInSiblingModeInMarkup() throws {
        let folder = try tmp.dir("Elsewhere")
        let pdf = try tmp.file("Elsewhere/deck.pdf")
        library.open(pdf)
        library.requestImport(.folder, reopening: pdf, startsMarkup: true)
        #expect(library.importing)
        library.finishImport(.success(folder))
        #expect(library.roots.count == 1)
        guard case .sibling = library.openDocument?.plan else { Issue.record("expected sibling plan"); return }
        #expect(library.openDocument?.startInMarkup == true)
    }

    @Test func relinkingFromTheBadgeDoesNotForceMarkup() throws {
        let folder = try tmp.dir("Elsewhere")
        let pdf = try tmp.file("Elsewhere/deck.pdf")
        library.requestImport(.folder, reopening: pdf)
        library.finishImport(.success(folder))
        #expect(library.openDocument?.startInMarkup == false)
    }

    @Test func grantingAFolderThatDoesNotContainThePDFFallsBack() throws {
        let other = try tmp.dir("Other")
        let pdf = try tmp.file("Elsewhere/deck.pdf")
        library.requestImport(.folder, reopening: pdf)
        library.finishImport(.success(other))
        #expect(library.openDocument?.plan == .fallback)
    }

    @Test func aFailedFolderPickFallsBackInsteadOfRefusingToAnnotate() throws {
        let pdf = try tmp.file("Elsewhere/deck.pdf")
        library.requestImport(.folder, reopening: pdf)
        library.finishImport(.failure(CocoaError(.userCancelled)))
        #expect(library.openDocument?.plan == .fallback)
    }

    @Test func removingARecentForgetsIt() throws {
        let pdf = try tmp.file("deck.pdf")
        library.open(pdf)
        #expect(library.recentFiles.count == 1)
        library.removeRecent(library.recentFiles[0])
        #expect(library.recentFiles.isEmpty)
    }
}
