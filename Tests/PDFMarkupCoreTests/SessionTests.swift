import Foundation
import Testing
@testable import PDFMarkupCore

@Suite("DocumentSession: sidecar next to the PDF, ring and foreground reconciliation")
struct SessionTests {
    struct Env {
        let tmp: TempDir
        let dirs: AppDirectories
        let ring: SidecarVersionRing
        let legacy: LegacyContainerSidecars
        let root: URL
        let pdf: URL

        var store: SiblingSidecarStore { SiblingSidecarStore(scopes: [root], relatedItem: false, io: CoordinatedFileIO()) }
    }

    func makeEnv() throws -> Env {
        let tmp = try TempDir()
        let dirs = AppDirectories(applicationSupport: tmp.url.appendingPathComponent("AppSupport"))
        let io = CoordinatedFileIO()
        let root = try tmp.dir("Root")
        let pdf = try tmp.file("Root/deck.pdf")
        return Env(tmp: tmp, dirs: dirs, ring: SidecarVersionRing(directory: dirs.sidecarHistory, io: io),
                   legacy: LegacyContainerSidecars(directory: dirs.sidecars, io: io), root: root, pdf: pdf)
    }

    @Test func savesNextToThePDF() async throws {
        let env = try makeEnv()
        let session = DocumentSession(document: identity(env.pdf), store: env.store, legacy: env.legacy, ring: env.ring)
        #expect(await session.open() == OpenedSidecar(sidecarJSON: nil))
        #expect(await session.save("{\"schemaVersion\":1}") == SaveOutcome(ok: true, error: nil))
        let onDisk = try Data(contentsOf: env.root.appendingPathComponent("deck.pdfmarkup"))
        #expect(String(decoding: onDisk, as: UTF8.self) == "{\"schemaVersion\":1}")
        // Nothing is ever written to the app container.
        #expect(!FileManager.default.fileExists(atPath: env.dirs.sidecars.path))
    }

    @Test func aFailedWriteIsReportedAndNothingGoesToTheAppContainer() async throws {
        let env = try makeEnv()
        // Make the PDF's folder read-only so the sidecar write genuinely fails.
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: env.root.path)
        let session = DocumentSession(document: identity(env.pdf, sha: "feed"), store: env.store, legacy: env.legacy, ring: env.ring)
        _ = await session.open()
        let outcome = await session.save("{}")
        #expect(!outcome.ok)
        #expect(outcome.error != nil)
        #expect(!FileManager.default.fileExists(atPath: env.dirs.sidecars.path))
    }

    @Test func withoutAStoreTheDocumentOpensButMarkupCannotBeSaved() async throws {
        let env = try makeEnv()
        let session = DocumentSession(document: identity(env.pdf), store: nil, legacy: env.legacy, ring: env.ring)
        #expect(await session.open() == OpenedSidecar(sidecarJSON: nil))
        #expect(await session.save("{}") == SaveOutcome(ok: false, error: DocumentSession.noSidecarAccess))
    }

    @Test func movesAppContainerMarkupNextToThePDFOnOpen() async throws {
        let env = try makeEnv()
        let doc = identity(env.pdf, sha: "cafe")
        let io = CoordinatedFileIO()
        let old = env.legacy.sidecarURL(sha256: "cafe")
        try io.coordinatedWrite(Data("old".utf8), to: old, createParentDirectories: true)
        let session = DocumentSession(document: doc, store: env.store, legacy: env.legacy, ring: env.ring)
        #expect(await session.open() == OpenedSidecar(sidecarJSON: "old", movedFromAppStorage: true))
        #expect(try Data(contentsOf: env.root.appendingPathComponent("deck.pdfmarkup")) == Data("old".utf8))
        #expect(!FileManager.default.fileExists(atPath: old.path))
        #expect(!FileManager.default.fileExists(atPath: env.dirs.sidecars.path)) // the emptied folder goes too
        // Saved since: nothing to reconcile.
        #expect(await session.reconcileOnForeground(hasDirtyPages: false) == .upToDate)
    }

    @Test func doesNotMoveAppContainerMarkupOverAnUnreadableSidecar() async throws {
        let env = try makeEnv()
        let doc = identity(env.pdf, sha: "cafe")
        let old = env.legacy.sidecarURL(sha256: "cafe")
        try CoordinatedFileIO().coordinatedWrite(Data("old".utf8), to: old, createParentDirectories: true)
        let session = DocumentSession(document: doc, store: FailingStore(), legacy: env.legacy, ring: env.ring)
        #expect(await session.open() == OpenedSidecar(sidecarJSON: "old"))
        #expect(FileManager.default.fileExists(atPath: old.path))
    }

    @Test func keepsAppContainerMarkupWhenThereIsNoStore() async throws {
        let env = try makeEnv()
        let old = env.legacy.sidecarURL(sha256: "cafe")
        try CoordinatedFileIO().coordinatedWrite(Data("old".utf8), to: old, createParentDirectories: true)
        let session = DocumentSession(document: identity(env.pdf, sha: "cafe"), store: nil, legacy: env.legacy, ring: env.ring)
        #expect(await session.open() == OpenedSidecar(sidecarJSON: "old"))
        #expect(FileManager.default.fileExists(atPath: old.path))
    }

    @Test func preservesTheLoadedSidecarInTheRingEvenWhenItIsMalformed() async throws {
        let env = try makeEnv()
        try Data("{not json".utf8).write(to: SiblingSidecarStore.sidecarURL(forPDF: env.pdf))
        let session = DocumentSession(document: identity(env.pdf, sha: "bad"), store: env.store, legacy: env.legacy, ring: env.ring)
        #expect(await session.open().sidecarJSON == "{not json")
        _ = await session.save("{\"schemaVersion\":1}")
        #expect(try env.ring.versions(for: "bad").map { String(decoding: $0, as: UTF8.self) } == ["{not json"])
    }

    @Test func foregroundReconcileFollowsD8() async throws {
        let env = try makeEnv()
        let doc = identity(env.pdf, sha: "ring")
        let session = DocumentSession(document: doc, store: env.store, legacy: env.legacy, ring: env.ring)
        _ = await session.open()
        _ = await session.save("mine")
        #expect(await session.reconcileOnForeground(hasDirtyPages: false) == .upToDate)

        let sidecar = SiblingSidecarStore.sidecarURL(forPDF: env.pdf)
        try Data("theirs-1".utf8).write(to: sidecar)
        #expect(await session.reconcileOnForeground(hasDirtyPages: false) == .reload(sidecarJSON: "theirs-1"))
        #expect(await session.reconcileOnForeground(hasDirtyPages: false) == .upToDate) // now known

        try Data("theirs-2".utf8).write(to: sidecar)
        #expect(await session.reconcileOnForeground(hasDirtyPages: true) == .overwriteAfterBackup)
        #expect(try env.ring.versions(for: "ring").map { String(decoding: $0, as: UTF8.self) }.last == "theirs-2")
    }

    @Test func reconcilerDecisionTable() {
        let a = Data("a".utf8)
        let b = Data("b".utf8)
        #expect(ForegroundReconciler.decide(lastKnown: a, onDisk: a, hasDirtyPages: true) == .upToDate)
        #expect(ForegroundReconciler.decide(lastKnown: a, onDisk: nil, hasDirtyPages: false) == .upToDate)
        #expect(ForegroundReconciler.decide(lastKnown: a, onDisk: b, hasDirtyPages: false) == .reload(sidecarJSON: "b"))
        #expect(ForegroundReconciler.decide(lastKnown: nil, onDisk: b, hasDirtyPages: true) == .overwriteAfterBackup)
    }
}
