import CoreGraphics
import Foundation
import Testing
@testable import PDFMarkupCore

@Suite struct MissingSidecarTests {
    private func document(_ pdf: URL) -> DocumentIdentity { DocumentIdentity(pdfURL: pdf, fileName: pdf.lastPathComponent, sha256: "ab") }

    @Test func macReadOfAMissingSidecarNeverAsksTheFileProvider() throws {
        let tmp = try TempDir()
        let pdf = try tmp.file("deck.pdf")
        let io = SpyFileIO()
        let store = SiblingSidecarStore(scopes: [], relatedItem: true, io: io)
        #expect(try store.readSidecar(for: document(pdf)) == nil)
        #expect(io.calls.isEmpty)
    }

    @Test func macReadOfAnExistingOrLegacySidecarStaysCoordinated() throws {
        let tmp = try TempDir()
        let pdf = try tmp.file("deck.pdf")
        let legacy = try tmp.file("deck.pdf.excalidraw.json", contents: Data("old".utf8))
        let io = SpyFileIO()
        let store = SiblingSidecarStore(scopes: [], relatedItem: true, io: io)
        #expect(try store.readSidecar(for: document(pdf)) == Data("old".utf8))
        #expect(io.calls == ["read:\(legacy.lastPathComponent)"])
        _ = try tmp.file("deck.pdfmarkup", contents: Data("new".utf8))
        #expect(try store.readSidecar(for: document(pdf)) == Data("new".utf8))
        #expect(io.calls.last == "read:deck.pdfmarkup")
    }

    @Test func iOSReadOfAMissingSidecarStaysCoordinated() throws {
        let tmp = try TempDir()
        let pdf = try tmp.file("deck.pdf")
        let io = SpyFileIO()
        let store = SiblingSidecarStore(scopes: [], relatedItem: false, io: io)
        #expect(try store.readSidecar(for: document(pdf)) == nil)
        #expect(io.calls == ["read:deck.pdfmarkup", "read:deck.pdf.excalidraw.json"])
    }
}

@Suite struct PrintLayoutTests {
    private let letter = CGSize(width: 612, height: 792)
    private let printable = CGRect(x: 12, y: 12, width: 588, height: 768)

    @Test func aPageTheSizeOfThePaperPrintsAtFullSize() {
        let p = PrintLayout.place(page: letter, paper: letter, printable: printable)
        #expect(p == PrintPlacement(rect: CGRect(origin: .zero, size: letter), scale: 1, rotated: false))
    }

    @Test func aLandscapePageIsTurnedOntoPortraitPaper() {
        let p = PrintLayout.place(page: CGSize(width: 792, height: 612), paper: letter, printable: printable)
        #expect(p == PrintPlacement(rect: CGRect(origin: .zero, size: letter), scale: 1, rotated: true))
    }

    @Test func otherSizesFitThePrintableAreaCentredOnThePaper() {
        // Uneven unprintable edges (18 pt top, 40 pt bottom) must not push the page off centre.
        let uneven = CGRect(x: 18, y: 40, width: 576, height: 734)
        for page in [CGSize(width: 842, height: 1191), CGSize(width: 300, height: 400), CGSize(width: 960, height: 540)] {
            let p = PrintLayout.place(page: page, paper: letter, printable: uneven)
            #expect(abs(p.rect.midX - 306) < 0.01 && abs(p.rect.midY - 396) < 0.01)
            #expect(uneven.insetBy(dx: -0.01, dy: -0.01).contains(p.rect))
        }
    }
}
