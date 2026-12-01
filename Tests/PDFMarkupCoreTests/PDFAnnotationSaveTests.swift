import Foundation
import Testing
@testable import PDFMarkupCore

/// Update002: native annotations are written into the PDF itself.
@Suite("Writing the annotated PDF in place")
struct PDFAnnotationSaveTests {
    let tmp: TempDir
    let pdf: URL
    let original = Data("%PDF-1.7 original bytes".utf8)
    let annotated = Data("%PDF-1.7 annotated bytes".utf8)
    let dirs: AppDirectories

    init() throws {
        tmp = try TempDir()
        pdf = try tmp.file("Root/deck.pdf", contents: original)
        dirs = AppDirectories(applicationSupport: tmp.url.appendingPathComponent("AppSupport"))
    }

    func session(primary: Bool = true) throws -> DocumentSession {
        let io = CoordinatedFileIO()
        return DocumentSession(
            document: identity(pdf, sha: PDFFingerprint.sha256Hex(of: original)),
            primary: primary ? SiblingSidecarStore(root: pdf.deletingLastPathComponent(), io: io) : nil,
            fallback: AppContainerSidecarStore(directory: dirs.sidecars, io: io),
            ring: SidecarVersionRing(directory: dirs.sidecarHistory, io: io),
            pdfFile: CoordinatedPDFFile(url: pdf, scopes: [pdf], io: io)
        )
    }

    @Test func writesOverTheOriginalAndFollowsTheNewHash() async throws {
        let s = try session()
        let outcome = await s.savePDF(annotated)
        #expect(outcome == PDFSaveOutcome(ok: true, error: nil, sha256: PDFFingerprint.sha256Hex(of: annotated)))
        #expect(try Data(contentsOf: pdf) == annotated)
        #expect(await s.currentDocument.sha256 == PDFFingerprint.sha256Hex(of: annotated))
        #expect(s.document.sha256 == PDFFingerprint.sha256Hex(of: original))
        // A second save checks against the bytes it wrote itself, so it is not a conflict.
        let again = Data("%PDF-1.7 annotated twice".utf8)
        #expect(await s.savePDF(again).ok)
        #expect(try Data(contentsOf: pdf) == again)
    }

    @Test func neverOverwritesACopyChangedElsewhere() async throws {
        let s = try session()
        let synced = Data("%PDF-1.7 newer copy from another device".utf8)
        try synced.write(to: pdf)
        let outcome = await s.savePDF(annotated)
        #expect(!outcome.ok)
        #expect(outcome.error == DocumentSession.pdfChangedElsewhere)
        #expect(try Data(contentsOf: pdf) == synced)
    }

    @Test func refusesBytesThatAreNotAPDF() async throws {
        let s = try session()
        #expect(await !s.savePDF(Data("<html>".utf8)).ok)
        #expect(try Data(contentsOf: pdf) == original)
    }

    @Test func failsCleanlyWithoutAPDFFile() async throws {
        let io = CoordinatedFileIO()
        let s = DocumentSession(
            document: identity(pdf),
            primary: nil,
            fallback: AppContainerSidecarStore(directory: dirs.sidecars, io: io),
            ring: SidecarVersionRing(directory: dirs.sidecarHistory, io: io)
        )
        #expect(await !s.savePDF(annotated).ok)
    }

    @Test func fallbackMarkupFollowsThePDFsNewHash() async throws {
        let s = try session(primary: false)
        _ = await s.open()
        #expect(await s.save(#"{"schemaVersion":1}"#).ok)
        #expect(await s.savePDF(annotated).ok)
        // Reopening the annotated PDF finds the markup under the new hash, not as an "earlier version".
        let io = CoordinatedFileIO()
        let reopened = DocumentSession(
            document: identity(pdf, sha: PDFFingerprint.sha256Hex(of: annotated)),
            primary: nil,
            fallback: AppContainerSidecarStore(directory: dirs.sidecars, io: io),
            ring: SidecarVersionRing(directory: dirs.sidecarHistory, io: io)
        )
        let opened = await reopened.open()
        #expect(opened.sidecarJSON == #"{"schemaVersion":1}"#)
        #expect(!opened.recoveredFromEarlierPDFVersion)
    }

    @MainActor
    @Test func bridgeSavePdfWritesRepliesAndHandsTheBytesToTheShell() async throws {
        let transport = MemoryBridgeTransport()
        let controller = DocumentBridgeController(session: try session(), transport: transport, pdfURLForWeb: "pdfmarkup://app/__document__/t.pdf", platform: .macos)
        var served: Data?
        controller.onPDFSaved = { served = $0 }
        transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        transport.receiveFromWeb(.savePdf(requestId: "pdf-1", pdfBase64: annotated.base64EncodedString()))
        await controller.drainIO()
        #expect(transport.sent.last == .pdfSaveResult(requestId: "pdf-1", ok: true, error: nil))
        #expect(served == annotated)
        #expect(try Data(contentsOf: pdf) == annotated)

        transport.receiveFromWeb(.savePdf(requestId: "pdf-2", pdfBase64: "%%%"))
        await controller.drainIO()
        #expect(transport.sent.last == .pdfSaveResult(requestId: "pdf-2", ok: false, error: "the annotated PDF was not valid base64"))
    }
}
