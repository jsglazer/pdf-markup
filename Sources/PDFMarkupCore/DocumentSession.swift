import Foundation

/// D8 foreground rule: what to do when the app returns to the foreground.
public enum ReconcileAction: Equatable, Sendable {
    /// Disk matches what this session last read or wrote.
    case upToDate
    /// The sidecar changed on disk and nothing is dirty: reload it into the web core.
    case reload(sidecarJSON: String)
    /// The sidecar changed on disk while pages are dirty: the external version was backed up to the
    /// ring; flush the web core so it overwrites (last-write-wins, v1).
    case overwriteAfterBackup
}

public enum ForegroundReconciler {
    /// Pure decision. `onDisk == nil` (sidecar deleted elsewhere) keeps the in-memory scene.
    public static func decide(lastKnown: Data?, onDisk: Data?, hasDirtyPages: Bool) -> ReconcileAction {
        guard let onDisk, onDisk != lastKnown else { return .upToDate }
        if hasDirtyPages { return .overwriteAfterBackup }
        return .reload(sidecarJSON: String(decoding: onDisk, as: UTF8.self))
    }
}

public struct OpenedSidecar: Equatable, Sendable {
    public let sidecarJSON: String?
    /// True when the markup came from the pre-1.0.11 app-container store and was saved for an earlier
    /// version of the PDF at the same location (its bytes changed since).
    public let recoveredFromEarlierPDFVersion: Bool
    /// True when the markup was moved out of the pre-1.0.11 app-container store into the sidecar beside
    /// the PDF on this open.
    public let movedFromAppStorage: Bool

    public init(sidecarJSON: String?, recoveredFromEarlierPDFVersion: Bool = false, movedFromAppStorage: Bool = false) {
        self.sidecarJSON = sidecarJSON
        self.recoveredFromEarlierPDFVersion = recoveredFromEarlierPDFVersion
        self.movedFromAppStorage = movedFromAppStorage
    }
}

/// Result of writing the annotated PDF over the original (Update002).
public struct PDFSaveOutcome: Equatable, Sendable {
    public let ok: Bool
    public let error: String?
    /// SHA-256 of the bytes now on disk (nil when the write did not happen).
    public let sha256: String?
}

/// The open PDF file itself, for native annotations written in place. Injected so tests use a temp file.
public protocol PDFFileStore: Sendable {
    func readPDF() throws -> Data?
    func writePDF(_ data: Data) throws
}

/// Production `PDFFileStore`: coordinated read / atomic coordinated write of the PDF, under the security
/// scope of the PDF's own URL and, when there is one, of the granted root folder that covers it.
public struct CoordinatedPDFFile: PDFFileStore {
    public let url: URL
    public let scopes: [URL]
    private let io: FileCoordinating

    public init(url: URL, scopes: [URL], io: FileCoordinating) {
        self.url = url
        self.scopes = scopes
        self.io = io
    }

    private func withScopes<T>(_ body: () throws -> T) rethrows -> T {
        let started = scopes.map { ($0, $0.startAccessingSecurityScopedResource()) }
        defer { for (scope, didStart) in started where didStart { scope.stopAccessingSecurityScopedResource() } }
        return try body()
    }

    public func readPDF() throws -> Data? {
        try withScopes { try io.coordinatedRead(at: url) }
    }

    public func writePDF(_ data: Data) throws {
        try withScopes { try io.coordinatedWrite(data, to: url, createParentDirectories: false) }
    }
}

public struct SaveOutcome: Equatable, Sendable {
    public let ok: Bool
    public let error: String?

    public init(ok: Bool, error: String?) {
        self.ok = ok
        self.error = error
    }
}

/// One open document's sidecar lifecycle: open, coordinated saves next to the PDF, the D8 version ring
/// and foreground reconciliation. No WKWebView, no UI — fully testable.
///
/// An actor on its own serial dispatch queue: every `NSFileCoordinator` call it makes (which can block
/// while a File Provider downloads, uploads or holds a presenter lock) runs there, never on the main
/// thread, and never on a Swift-concurrency cooperative thread either.
public actor DocumentSession {
    /// The document as it was opened. After annotations are written into the PDF its bytes (and so its
    /// hash) change; `currentDocument` follows them.
    public nonisolated let document: DocumentIdentity
    private var identity: DocumentIdentity
    private let pdfFile: PDFFileStore?
    private let queue = DispatchSerialQueue(label: "com.jsglazer.pdf-markup.session", qos: .userInitiated)
    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    private let store: SidecarStorageProvider?
    private let legacy: LegacyContainerSidecars?
    private let ring: SidecarVersionRing
    /// Bytes this session last read from or wrote to the sidecar.
    private var lastKnown: Data?

    public static let noSidecarAccess = "Markup is saved in a file next to the PDF, and this app has no access to the PDF's folder."

    /// - Parameters:
    ///   - store: the sidecar next to the PDF; nil when it cannot be reached (iOS, folder not granted) —
    ///     the document opens, but markup cannot be saved.
    ///   - legacy: the pre-1.0.11 app-container sidecars, moved next to the PDF on open.
    ///   - pdfFile: the PDF itself, for native annotations; nil → `savePDF` always fails.
    public init(document: DocumentIdentity, store: SidecarStorageProvider?, legacy: LegacyContainerSidecars? = nil, ring: SidecarVersionRing, pdfFile: PDFFileStore? = nil) {
        self.document = document
        identity = document
        self.pdfFile = pdfFile
        self.store = store
        self.legacy = legacy
        self.ring = ring
    }

    /// Reads the sidecar next to the PDF. When there is none, markup this PDF had in the old app-container
    /// store is moved next to it (written, then the container copy deleted). The loaded bytes go into the
    /// ring before any save can overwrite them, so even a malformed sidecar is preserved.
    public func open() -> OpenedSidecar {
        var data: Data?
        var readable = store != nil
        if let store {
            do {
                data = try store.readSidecar(for: identity)
            } catch {
                readable = false // never move old markup over a sidecar that exists but could not be read
            }
        }
        lastKnown = data
        var recovered = false
        var moved = false
        if data == nil, let legacy, let found = try? legacy.find(for: identity) {
            data = found.data
            recovered = found.fromEarlierPDFVersion
            if readable, let store, (try? store.writeSidecar(found.data, for: identity)) != nil {
                lastKnown = found.data
                legacy.remove(found)
                moved = true
            }
        }
        if let data { _ = try? ring.push(data, for: identity.sha256) }
        return OpenedSidecar(sidecarJSON: data.map { String(decoding: $0, as: UTF8.self) }, recoveredFromEarlierPDFVersion: recovered, movedFromAppStorage: moved)
    }

    /// Coordinated atomic write of the sidecar next to the PDF. There is no other place to save: a
    /// failure is reported, and the web core keeps the page dirty.
    public func save(_ sidecarJSON: String) -> SaveOutcome {
        guard let store else { return SaveOutcome(ok: false, error: Self.noSidecarAccess) }
        let data = Data(sidecarJSON.utf8)
        do {
            try store.writeSidecar(data, for: identity)
            lastKnown = data
            return SaveOutcome(ok: true, error: nil)
        } catch {
            return SaveOutcome(ok: false, error: error.localizedDescription)
        }
    }

    /// D8 foreground check. Backs up an external version to the ring before it is overwritten.
    public func reconcileOnForeground(hasDirtyPages: Bool) -> ReconcileAction {
        let onDisk = try? store?.readSidecar(for: identity)
        let action = ForegroundReconciler.decide(lastKnown: lastKnown, onDisk: onDisk, hasDirtyPages: hasDirtyPages)
        switch action {
        case .upToDate:
            break
        case .reload:
            lastKnown = onDisk
        case .overwriteAfterBackup:
            if let onDisk { _ = try? ring.push(onDisk, for: identity.sha256) }
        }
        return action
    }

    /// The document with the hash of the PDF bytes now on disk.
    public var currentDocument: DocumentIdentity { identity }

    public static let pdfChangedElsewhere = "The PDF was changed by another app or device after it was opened here. Close it and open it again to keep annotating."

    /// Native annotations (Update002): writes `data` (the whole annotated PDF from the web core) over the
    /// original with a coordinated, atomic write — but only if the file on disk is still exactly what this
    /// session last read or wrote, so a newer copy synced from elsewhere is never overwritten.
    public func savePDF(_ data: Data) -> PDFSaveOutcome {
        guard let pdfFile else { return PDFSaveOutcome(ok: false, error: "This PDF cannot be written.", sha256: nil) }
        guard data.count > 8, data.prefix(5) == Data("%PDF-".utf8) else {
            return PDFSaveOutcome(ok: false, error: "The annotated PDF was not a valid PDF; nothing was written.", sha256: nil)
        }
        do {
            guard let onDisk = try pdfFile.readPDF() else {
                return PDFSaveOutcome(ok: false, error: "The PDF is no longer at its location.", sha256: nil)
            }
            guard PDFFingerprint.sha256Hex(of: onDisk) == identity.sha256 else {
                return PDFSaveOutcome(ok: false, error: Self.pdfChangedElsewhere, sha256: nil)
            }
            try pdfFile.writePDF(data)
        } catch {
            return PDFSaveOutcome(ok: false, error: error.localizedDescription, sha256: nil)
        }
        let sha = PDFFingerprint.sha256Hex(of: data)
        identity = DocumentIdentity(pdfURL: identity.pdfURL, fileName: identity.fileName, sha256: sha)
        return PDFSaveOutcome(ok: true, error: nil, sha256: sha)
    }

    /// Snapshot of the final state into the ring when the document closes.
    public func close() {
        if let lastKnown { _ = try? ring.push(lastKnown, for: identity.sha256) }
    }
}
