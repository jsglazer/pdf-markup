import Foundation
import Testing
@testable import PDFMarkupCore

/// Fixes for the 2026-12-08 audit: what a save does to the PDF file.
@Suite("PDF backups and file metadata")
struct PDFBackupTests {
    let tmp: TempDir
    let pdf: URL
    let original = Data("%PDF-1.7 original bytes".utf8)
    let annotated = Data("%PDF-1.7 annotated bytes".utf8)
    let backups: PDFBackups

    init() throws {
        tmp = try TempDir()
        pdf = try tmp.file("Root/deck.pdf", contents: original)
        backups = PDFBackups(directory: tmp.url.appendingPathComponent("Backups", isDirectory: true))
    }

    func session(_ backups: PDFBackups? = nil) -> DocumentSession {
        let io = CoordinatedFileIO()
        return DocumentSession(
            document: identity(pdf, sha: PDFFingerprint.sha256Hex(of: original)),
            store: nil,
            ring: SidecarVersionRing(directory: tmp.url.appendingPathComponent("Ring"), io: io),
            pdfFile: CoordinatedPDFFile(url: pdf, scopes: [], io: io),
            backups: backups ?? self.backups
        )
    }

    func kept() -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: backups.directory, includingPropertiesForKeys: nil)) ?? []
    }

    @Test func keepsTheOriginalOncePerSession() async throws {
        let s = session()
        #expect(await s.savePDF(annotated).ok)
        #expect(await s.savePDF(Data("%PDF-1.7 annotated twice".utf8)).ok)
        #expect(kept().count == 1)
        #expect(try Data(contentsOf: #require(kept().first)) == original)
        #expect(await s.unsavedCopy == nil)
    }

    @Test func writesNothingWhenTheOriginalCannotBeBackedUp() async throws {
        let blocked = try tmp.file("blocked", contents: Data()) // a file where the folder should be
        let outcome = await session(PDFBackups(directory: blocked)).savePDF(annotated)
        #expect(!outcome.ok)
        #expect(try Data(contentsOf: pdf) == original)
    }

    @Test func annotationsThatCannotBeSavedAreKeptAndTheCopyGoesAfterASuccessfulSave() async throws {
        let s = session()
        let synced = Data("%PDF-1.7 newer copy from another device".utf8)
        try synced.write(to: pdf)
        let outcome = await s.savePDF(annotated)
        #expect(outcome.error?.hasPrefix(DocumentSession.pdfChangedElsewhere) == true)
        #expect(try Data(contentsOf: pdf) == synced)
        let later = Data("%PDF-1.7 annotated again".utf8)
        #expect(await !s.savePDF(later).ok)
        #expect(kept().count == 1)
        #expect(try Data(contentsOf: #require(await s.unsavedCopy)) == later)
        try original.write(to: pdf)
        #expect(await s.savePDF(later).ok)
        #expect(await s.unsavedCopy == nil)
        #expect(try kept().map { try Data(contentsOf: $0) } == [original])
    }

    @Test func savingKeepsTagsCreationDateAndPermissions() async throws {
        let tag = Data("tag".utf8)
        let name = "com.apple.metadata:_kMDItemUserTags"
        #expect(tag.withUnsafeBytes { setxattr(pdf.path, name, $0.baseAddress, tag.count, 0, 0) } == 0)
        let created = Date(timeIntervalSince1970: 1_500_000_000)
        try FileManager.default.setAttributes([.creationDate: created, .posixPermissions: 0o600], ofItemAtPath: pdf.path)
        #expect(await session().savePDF(annotated).ok)
        #expect(try Data(contentsOf: pdf) == annotated)
        var value = Data(count: tag.count)
        #expect(value.withUnsafeMutableBytes { getxattr(pdf.path, name, $0.baseAddress, tag.count, 0, 0) } == tag.count)
        #expect(value == tag)
        let info = try FileManager.default.attributesOfItem(atPath: pdf.path)
        #expect(info[.creationDate] as? Date == created)
        #expect(info[.posixPermissions] as? Int == 0o600)
    }

    @Test func veryLongNamesStillBackUp() throws {
        let url = try backups.keep(original, as: .original, of: String(repeating: "é", count: 120) + ".pdf", sha256: "abcdef0123")
        #expect(url.lastPathComponent.utf8.count < 255)
    }

    @Test func pruningDropsOldCopiesThenTheOldestOriginalsOverTheLimit() throws {
        let now = Date()
        func keep(_ kind: PDFBackups.Kind, _ name: String, daysOld: Double) throws -> URL {
            let url = try backups.keep(Data(count: 100), as: kind, of: name, sha256: "abcdef")
            try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-daysOld * 86400)], ofItemAtPath: url.path)
            return url
        }
        let expired = try keep(.original, "expired.pdf", daysOld: 31)
        let overLimit = try keep(.original, "older.pdf", daysOld: 5)
        let unsaved = try keep(.unsaved, "unsaved.pdf", daysOld: 6)
        let newest = try keep(.original, "newest.pdf", daysOld: 1)
        let mine = backups.directory.appendingPathComponent("mine.pdf")
        try Data().write(to: mine)
        try FileManager.default.setAttributes([.modificationDate: Date.distantPast], ofItemAtPath: mine.path)
        let removed = try backups.prune(maxBytes: 150, now: now)
        #expect(Set(removed) == [expired.lastPathComponent, overLimit.lastPathComponent])
        for url in [unsaved, newest, mine] { #expect(FileManager.default.fileExists(atPath: url.path)) }
    }
}
