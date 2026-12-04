import Foundation
import Testing
@testable import PDFMarkupCore

@MainActor
@Suite("DocumentBridgeController over an in-memory transport (no WKWebView)")
struct BridgeControllerTests {
    let tmp: TempDir
    let root: URL
    let pdf: URL
    let transport = MemoryBridgeTransport()
    let controller: DocumentBridgeController
    let ring: SidecarVersionRing

    init() throws {
        tmp = try TempDir()
        root = try tmp.dir("Root")
        pdf = try tmp.file("Root/deck.pdf")
        let dirs = AppDirectories(applicationSupport: tmp.url.appendingPathComponent("AppSupport"))
        ring = SidecarVersionRing(directory: dirs.sidecarHistory, io: CoordinatedFileIO())
        let session = DocumentSession(
            document: identity(pdf, sha: "s1"),
            store: SiblingSidecarStore(scopes: [root], relatedItem: false, io: CoordinatedFileIO()),
            legacy: LegacyContainerSidecars(directory: dirs.sidecars, io: CoordinatedFileIO()),
            ring: ring
        )
        controller = DocumentBridgeController(session: session, transport: transport, pdfURLForWeb: "pdfmarkup://app/__document__/t.pdf", platform: .ios)
    }

    /// Polls (bounded, 5 s) until the controller has sent its flushRequest. Session I/O now runs on the
    /// session's own queue, so yielding the main actor alone is not enough to let it finish.
    func waitForFlushRequest() async {
        let deadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < deadline {
            if case .flushRequest = transport.sent.last { return }
            try? await Task.sleep(for: .milliseconds(2))
        }
        Issue.record("no flushRequest was sent")
    }

    @Test func readyOpensTheDocumentWithASchemeURLNotBytes() async throws {
        try transport.receiveFromWeb(json: #"{"type":"ready","protocolVersion":5}"#)
        await controller.drainIO()
        #expect(transport.sent == [
            .openDocument(pdfURL: "pdfmarkup://app/__document__/t.pdf", fileName: "deck.pdf", sha256: "s1", sidecarJSON: nil, platform: .ios, storageMode: .sibling),
            .markupAccess(needsGrant: false, startInMarkup: false),
        ])
    }

    @Test func markupOnAGrantedPDFIsAllowedAtOnce() async throws {
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await controller.drainIO()
        var asked = false
        controller.onMarkupGrantRequested = { asked = true }
        try transport.receiveFromWeb(json: #"{"type":"requestMarkupGrant"}"#)
        #expect(!asked)
        #expect(transport.sent.last == .enterMarkup)
    }

    @Test func markupWithoutFolderAccessAsksTheShellEveryTimeAndReportsFailedSavesOnce() async throws {
        let dirs = AppDirectories(applicationSupport: tmp.url.appendingPathComponent("AppSupport2"))
        let session = DocumentSession(
            document: identity(pdf, sha: "s1"),
            store: nil,
            ring: SidecarVersionRing(directory: dirs.sidecarHistory, io: CoordinatedFileIO())
        )
        let t = MemoryBridgeTransport()
        let c = DocumentBridgeController(session: session, transport: t, pdfURLForWeb: "pdfmarkup://app/__document__/t.pdf", platform: .ios, markupNeedsGrant: true)
        var asked = 0
        var notices: [String] = []
        c.onMarkupGrantRequested = { asked += 1 }
        c.onNotice = { notices.append($0) }
        t.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await c.drainIO()
        #expect(t.sent.last == .markupAccess(needsGrant: true, startInMarkup: false))
        t.receiveFromWeb(.requestMarkupGrant)
        t.receiveFromWeb(.requestMarkupGrant) // a cancelled folder picker: asking again opens it again
        #expect(asked == 2)
        #expect(t.sent.last == .markupAccess(needsGrant: true, startInMarkup: false)) // Markup never starts without access
        t.receiveFromWeb(.saveScene(requestId: "a", sidecarJSON: "{}"))
        t.receiveFromWeb(.saveScene(requestId: "b", sidecarJSON: "{}"))
        await c.drainIO()
        #expect(t.sent.last == .saveResult(requestId: "b", ok: false, storageMode: .sibling, error: DocumentSession.noSidecarAccess))
        #expect(notices.count == 1)
        #expect(!FileManager.default.fileExists(atPath: dirs.sidecars.path))
    }

    @Test func modeChangesReachTheShell() throws {
        var modes: [WebMode] = []
        controller.onModeChange = { modes.append($0) }
        try transport.receiveFromWeb(json: #"{"type":"modeChanged","mode":"markup"}"#)
        try transport.receiveFromWeb(json: #"{"type":"modeChanged","mode":"reading"}"#)
        #expect(modes == [.markup, .reading])
    }

    @Test func saveSceneIsWrittenAndAcknowledged() async throws {
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        try transport.receiveFromWeb(json: #"{"type":"saveScene","requestId":"save-1","sidecarJSON":"{\"schemaVersion\":1}"}"#)
        await controller.drainIO()
        #expect(transport.sent.last == .saveResult(requestId: "save-1", ok: true, storageMode: .sibling, error: nil))
        #expect(try String(contentsOf: SiblingSidecarStore.sidecarURL(forPDF: pdf), encoding: .utf8) == #"{"schemaVersion":1}"#)
    }

    @Test func backgroundFlushWaitsForTheWebCore() async throws {
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await controller.drainIO()
        async let saved = controller.requestFlush(.background)
        await waitForFlushRequest()
        guard case let .flushRequest(requestId, reason) = transport.sent.last else {
            Issue.record("expected flushRequest, got \(String(describing: transport.sent.last))")
            controller.abandonPendingFlushes()
            _ = await saved
            return
        }
        #expect(reason == .background)
        transport.receiveFromWeb(.saveScene(requestId: "save-9", sidecarJSON: "flushed"))
        await controller.drainIO()
        transport.receiveFromWeb(.flushComplete(requestId: requestId, saved: true))
        #expect(await saved == true)
        #expect(try String(contentsOf: SiblingSidecarStore.sidecarURL(forPDF: pdf), encoding: .utf8) == "flushed")
    }

    @Test func flushBeforeReadyReturnsImmediately() async {
        #expect(await controller.requestFlush(.close) == false)
    }

    @Test func foregroundReloadsWhenCleanAndOverwritesAfterBackupWhenDirty() async throws {
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        transport.receiveFromWeb(.saveScene(requestId: "save-1", sidecarJSON: "mine"))
        await controller.drainIO()
        let sidecar = SiblingSidecarStore.sidecarURL(forPDF: pdf)

        try Data("theirs".utf8).write(to: sidecar)
        #expect(await controller.handleForeground() == .reload(sidecarJSON: "theirs"))
        #expect(transport.sent.last == .reloadScene(sidecarJSON: "theirs"))

        try Data("theirs-again".utf8).write(to: sidecar)
        transport.receiveFromWeb(.dirtyChanged(dirty: true))
        async let action = controller.handleForeground()
        await waitForFlushRequest()
        if case let .flushRequest(id, reason) = transport.sent.last {
            #expect(reason == .conflict)
            transport.receiveFromWeb(.flushComplete(requestId: id, saved: true))
        } else {
            controller.abandonPendingFlushes()
        }
        #expect(await action == .overwriteAfterBackup)
        #expect(try ring.versions(for: "s1").map { String(decoding: $0, as: UTF8.self) }.last == "theirs-again")
    }

    @Test func exportPayloadIsDecodedFromBase64() throws {
        var exported: (String, Data)?
        controller.onExportReady = { exported = ($0, $1) }
        transport.receiveFromWeb(.exportReady(fileName: "deck-marked.pdf", pdfBase64: Data("%PDF-1.7".utf8).base64EncodedString()))
        #expect(exported?.0 == "deck-marked.pdf")
        #expect(exported?.1 == Data("%PDF-1.7".utf8))
    }

    @Test func printRequestWaitsForReadyAndPayloadIsDecoded() throws {
        controller.requestPrint()
        #expect(!transport.sent.contains(.requestPrint))
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        controller.requestPrint()
        #expect(transport.sent.contains(.requestPrint))

        var printed: (String, Data)?
        var failure: String?
        controller.onPrintReady = { printed = ($0, $1) }
        controller.onPrintFailed = { failure = $0 }
        transport.receiveFromWeb(.printReady(fileName: "deck-marked.pdf", pdfBase64: Data("%PDF-1.7".utf8).base64EncodedString()))
        #expect(printed?.0 == "deck-marked.pdf")
        #expect(printed?.1 == Data("%PDF-1.7".utf8))
        transport.receiveFromWeb(.printReady(fileName: "x.pdf", pdfBase64: "%%%"))
        #expect(failure == "print payload was not valid base64")
    }

    @Test func findRequestWaitsForReady() throws {
        controller.requestFind(.open)
        #expect(!transport.sent.contains(.find(action: .open)))
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        controller.requestFind(.open)
        controller.requestFind(.previous)
        #expect(transport.sent.contains(.find(action: .open)))
        #expect(transport.sent.contains(.find(action: .previous)))
    }
}
