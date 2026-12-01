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
    public let storageMode: StorageMode
    /// True when no sidecar matched this PDF's bytes and the one shown was saved for an earlier version
    /// of the PDF at the same location (fallback store, path-keyed index).
    public let recoveredFromEarlierPDFVersion: Bool

    public init(sidecarJSON: String?, storageMode: StorageMode, recoveredFromEarlierPDFVersion: Bool = false) {
        self.sidecarJSON = sidecarJSON
        self.storageMode = storageMode
        self.recoveredFromEarlierPDFVersion = recoveredFromEarlierPDFVersion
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
    public let storageMode: StorageMode
    public let error: String?
}

/// One open document's sidecar lifecycle: open, coordinated saves with automatic D1 fallback,
/// the D8 version ring and foreground reconciliation. No WKWebView, no UI — fully testable.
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
    private let primary: SidecarStorageProvider?
    private let fallback: SidecarStorageProvider
    private let ring: SidecarVersionRing
    public private(set) var storageMode: StorageMode
    /// Bytes this session last read from or wrote to the active store.
    private var lastKnown: Data?

    /// - Parameters:
    ///   - primary: the sibling store when a root covers the PDF; nil → fallback mode from the start.
    ///   - fallback: the app-container store.
    ///   - pdfFile: the PDF itself, for native annotations; nil → `savePDF` always fails.
    public init(document: DocumentIdentity, primary: SidecarStorageProvider?, fallback: SidecarStorageProvider, ring: SidecarVersionRing, pdfFile: PDFFileStore? = nil) {
        self.document = document
        identity = document
        self.pdfFile = pdfFile
        self.primary = primary
        self.fallback = fallback
        self.ring = ring
        storageMode = primary == nil ? .fallback : .sibling
    }

    private var active: SidecarStorageProvider {
        if storageMode == .sibling, let primary { return primary }
        return fallback
    }

    /// Reads the sidecar. In sibling mode a missing sibling falls back to an earlier fallback copy
    /// (e.g. written while the folder was not granted). The loaded bytes go into the ring before any
    /// save can overwrite them, so even a malformed sidecar is preserved.
    public func open() -> OpenedSidecar {
        var data: Data?
        if storageMode == .sibling, let primary {
            do {
                data = try primary.readSidecar(for: identity)
                lastKnown = data
            } catch {
                storageMode = .fallback // sibling unreadable → behave as fallback (D1)
            }
        }
        if data == nil {
            data = try? fallback.readSidecar(for: identity)
            if storageMode == .fallback { lastKnown = data }
        }
        var recovered = false
        if data == nil, let earlier = try? fallback.readSidecarFromEarlierPDFVersion(for: identity) {
            // The PDF's bytes changed. Show the earlier markup instead of an empty document; lastKnown
            // stays nil, so the first save writes it under the new hash.
            data = earlier
            recovered = true
        }
        if let data { _ = try? ring.push(data, for: identity.sha256) }
        return OpenedSidecar(sidecarJSON: data.map { String(decoding: $0, as: UTF8.self) }, storageMode: storageMode, recoveredFromEarlierPDFVersion: recovered)
    }

    /// Coordinated atomic write. If the sibling write fails, switches to the fallback store for the
    /// rest of the session (D1) and writes there.
    public func save(_ sidecarJSON: String) -> SaveOutcome {
        let data = Data(sidecarJSON.utf8)
        if storageMode == .sibling, let primary {
            do {
                try primary.writeSidecar(data, for: identity)
                lastKnown = data
                return SaveOutcome(ok: true, storageMode: .sibling, error: nil)
            } catch {
                storageMode = .fallback
            }
        }
        do {
            try fallback.writeSidecar(data, for: identity)
            lastKnown = data
            return SaveOutcome(ok: true, storageMode: .fallback, error: nil)
        } catch {
            return SaveOutcome(ok: false, storageMode: storageMode, error: error.localizedDescription)
        }
    }

    /// D8 foreground check. Backs up an external version to the ring before it is overwritten.
    public func reconcileOnForeground(hasDirtyPages: Bool) -> ReconcileAction {
        let onDisk = try? active.readSidecar(for: identity)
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
        // The app-container store is keyed by the PDF's hash: carry the markup over to the new key so the
        // next open finds it directly (rather than as "markup from an earlier version of the PDF").
        if storageMode == .fallback, let lastKnown { try? fallback.writeSidecar(lastKnown, for: identity) }
        return PDFSaveOutcome(ok: true, error: nil, sha256: sha)
    }

    /// Snapshot of the final state into the ring when the document closes.
    public func close() {
        if let lastKnown { _ = try? ring.push(lastKnown, for: identity.sha256) }
    }

    /// The file a "Export sidecar" share action should hand to the share sheet (fallback mode).
    public var activeSidecarURL: URL {
        active.sidecarURL(for: identity)
    }

    /// Fallback-mode "Export": copies the active sidecar to `target` (a share-sheet scratch file) on the
    /// session queue. Returns false when there is no markup yet.
    public func copyActiveSidecar(to target: URL, io: FileCoordinating) throws -> Bool {
        guard let data = try active.readSidecar(for: identity) else { return false }
        try io.coordinatedWrite(data, to: target, createParentDirectories: true)
        return true
    }
}
