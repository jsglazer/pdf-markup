import Foundation
import Testing
@testable import PDFMarkupCore

@Suite("Sidecar stores: coordinated atomic read/write cycles")
struct StorageTests {
    @Test func siblingStoreNamesWritesAndReadsNextToThePDF() throws {
        let tmp = try TempDir()
        let root = try tmp.dir("Dropboxish/Slides")
        let pdf = try tmp.file("Dropboxish/Slides/Week 3/deck.pdf")
        let io = SpyFileIO()
        let store = SiblingSidecarStore(scopes: [root], relatedItem: false, io: io)
        let doc = identity(pdf)

        // Same base name, new extension: what the macOS sandbox accepts as a related item of the PDF.
        #expect(store.sidecarURL(for: doc).lastPathComponent == "deck.pdfmarkup")
        #expect(store.sidecarURL(for: doc).deletingLastPathComponent().standardizedFileURL == pdf.deletingLastPathComponent().standardizedFileURL)
        #expect(try store.readSidecar(for: doc) == nil)

        try store.writeSidecar(Data("v1".utf8), for: doc)
        try store.writeSidecar(Data("v2-longer".utf8), for: doc)
        #expect(try store.readSidecar(for: doc) == Data("v2-longer".utf8))
        #expect(io.calls == ["read:deck.pdfmarkup", "read:deck.pdf.excalidraw.json", "write:deck.pdfmarkup", "write:deck.pdfmarkup", "read:deck.pdfmarkup"])

        // Atomic writes leave no temporary files behind.
        let siblings = try FileManager.default.contentsOfDirectory(atPath: pdf.deletingLastPathComponent().path).sorted()
        #expect(siblings == ["deck.pdf", "deck.pdfmarkup"])
    }

    @Test func siblingNamesKeepOnlyTheBaseName() {
        let dir = URL(fileURLWithPath: "/x/Slides", isDirectory: true)
        #expect(SiblingSidecarStore.sidecarURL(forPDF: dir.appendingPathComponent("Week 3.v2.pdf")).lastPathComponent == "Week 3.v2.pdfmarkup")
        #expect(SiblingSidecarStore.sidecarURL(forPDF: dir.appendingPathComponent("deck.PDF")).lastPathComponent == "deck.pdfmarkup")
        #expect(SiblingSidecarStore.legacySidecarURL(forPDF: dir.appendingPathComponent("deck.pdf")).lastPathComponent == "deck.pdf.excalidraw.json")
    }

    @Test func aPre1011SidecarIsReadAndReplacedByTheNewName() throws {
        let tmp = try TempDir()
        let pdf = try tmp.file("Slides/deck.pdf")
        let legacy = try tmp.file("Slides/deck.pdf.excalidraw.json", contents: Data("old".utf8))
        let store = SiblingSidecarStore(scopes: [], relatedItem: false, io: CoordinatedFileIO())
        #expect(try store.readSidecar(for: identity(pdf)) == Data("old".utf8))
        try store.writeSidecar(Data("new".utf8), for: identity(pdf))
        #expect(!FileManager.default.fileExists(atPath: legacy.path))
        #expect(try store.readSidecar(for: identity(pdf)) == Data("new".utf8))
    }

    @Test func relatedItemAccessReadsAndWritesBesideThePDF() throws {
        // Outside the sandbox (tests) the presenter is not needed, but the coordinated path must still work.
        let tmp = try TempDir()
        let pdf = try tmp.file("deck.pdf")
        let store = SiblingSidecarStore(scopes: [pdf], relatedItem: true, io: CoordinatedFileIO())
        try store.writeSidecar(Data("m".utf8), for: identity(pdf))
        #expect(try store.readSidecar(for: identity(pdf)) == Data("m".utf8))
    }

    @Test func coordinatedIOReturnsNilForMissingFilesAndListsMissingDirectoriesAsEmpty() throws {
        let tmp = try TempDir()
        let io = CoordinatedFileIO()
        #expect(try io.coordinatedRead(at: tmp.url.appendingPathComponent("missing.json")) == nil)
        #expect(try io.coordinatedList(directory: tmp.url.appendingPathComponent("nope")) == [])
        try io.coordinatedDelete(at: tmp.url.appendingPathComponent("missing.json"))
    }

    @Test func versionRingKeepsTheLastFiveDistinctVersionsInOrder() throws {
        let tmp = try TempDir()
        let ring = SidecarVersionRing(directory: tmp.url.appendingPathComponent("History"), io: CoordinatedFileIO())
        for i in 1...8 { #expect(try ring.push(Data("v\(i)".utf8), for: "sha")) }
        #expect(try ring.push(Data("v8".utf8), for: "sha") == false) // identical to newest → skipped
        #expect(try ring.versions(for: "sha").map { String(decoding: $0, as: UTF8.self) } == ["v4", "v5", "v6", "v7", "v8"])
        #expect(try ring.versions(for: "other").isEmpty)
    }

    @Test func fingerprintIsLowercaseHexSHA256() {
        #expect(PDFFingerprint.sha256Hex(of: Data("abc".utf8)) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
