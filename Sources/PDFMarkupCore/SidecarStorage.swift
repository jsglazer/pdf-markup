import Foundation

/// The PDF a sidecar belongs to.
public struct DocumentIdentity: Equatable, Sendable {
    public let pdfURL: URL
    public let fileName: String
    /// SHA-256 of the PDF bytes, lowercase hex.
    public let sha256: String

    public init(pdfURL: URL, fileName: String, sha256: String) {
        self.pdfURL = pdfURL
        self.fileName = fileName
        self.sha256 = sha256
    }
}

/// Injectable sidecar storage (§4 builder constraint). The web core and the bridge never know which
/// implementation is active; tests swap in failing or spying stores.
public protocol SidecarStorageProvider: Sendable {
    func sidecarURL(for document: DocumentIdentity) -> URL
    func readSidecar(for document: DocumentIdentity) throws -> Data?
    func writeSidecar(_ data: Data, for document: DocumentIdentity) throws
}

/// The only sidecar store (Update003 1.0.11): `deck.pdfmarkup` in the same folder as `deck.pdf`. There is
/// no on-device fallback; Excalidraw markup is always saved next to its PDF.
///
/// The name keeps the PDF's base name and changes only the extension, which is what lets the macOS App
/// Sandbox treat it as a *related item* of the PDF: a PDF the app can open, its sidecar can be read and
/// written beside it with no folder grant (`relatedItem`). iOS has no related items, so there the
/// sidecar needs a granted folder covering the PDF (its root is one of `scopes`).
///
/// Sidecars written before 1.0.11 were named `deck.pdf.excalidraw.json`. One is still read when no
/// `deck.pdfmarkup` exists (where the folder grant allows it) and is removed once the new file is written.
public struct SiblingSidecarStore: SidecarStorageProvider {
    public static let fileExtension = "pdfmarkup"
    public static let legacySuffix = ".excalidraw.json"

    /// Security scopes to hold during each access: the PDF's own URL and, when there is one, the granted
    /// root folder covering it.
    public let scopes: [URL]
    /// Coordinate as a related item of the PDF (macOS). Also lets a missing sidecar be recognized without coordination (see `isKnownMissing`).
    public let relatedItem: Bool
    private let io: FileCoordinating

    public init(scopes: [URL], relatedItem: Bool, io: FileCoordinating) {
        self.scopes = scopes
        self.relatedItem = relatedItem
        self.io = io
    }

    public func sidecarURL(for document: DocumentIdentity) -> URL {
        Self.sidecarURL(forPDF: document.pdfURL)
    }

    public static func sidecarURL(forPDF pdfURL: URL) -> URL {
        pdfURL.deletingPathExtension().appendingPathExtension(fileExtension)
    }

    public static func legacySidecarURL(forPDF pdfURL: URL) -> URL {
        pdfURL.deletingLastPathComponent().appendingPathComponent(pdfURL.lastPathComponent + legacySuffix, isDirectory: false)
    }

    private func withScopes<T>(_ body: () throws -> T) rethrows -> T {
        let started = scopes.map { ($0, $0.startAccessingSecurityScopedResource()) }
        defer { for (scope, didStart) in started where didStart { scope.stopAccessingSecurityScopedResource() } }
        return try body()
    }

    public func readSidecar(for document: DocumentIdentity) throws -> Data? {
        try withScopes {
            let primary = relatedItem ? document.pdfURL : nil
            let current = sidecarURL(for: document)
            if !isKnownMissing(current), let data = try io.coordinatedRead(at: current, relatedTo: primary) { return data }
            // A pre-1.0.11 sidecar: readable only under a folder grant; anything else means "none".
            let legacy = Self.legacySidecarURL(forPDF: document.pdfURL)
            return isKnownMissing(legacy) ? nil : try? io.coordinatedRead(at: legacy)
        }
    }

    /// Update010: a coordinated read of a file that does not exist makes macOS ask the folder's File Provider about it, and Dropbox was measured taking up to 25 s to answer ("Waiting for document…"); a file that exists is granted in milliseconds. So on the Mac a missing sidecar is recognized with a plain `lstat`, which the sandbox allows. A cloud file that is not downloaded still has its directory entry on macOS, so it is never mistaken for missing. On iOS it can be (a provider may hide it behind a placeholder), so there every read stays coordinated. Any error other than "no such file" also falls through to the coordinated read.
    private func isKnownMissing(_ url: URL) -> Bool {
        guard relatedItem else { return false }
        var info = stat()
        return lstat(url.path, &info) != 0 && errno == ENOENT
    }

    public func writeSidecar(_ data: Data, for document: DocumentIdentity) throws {
        try withScopes {
            try io.coordinatedWrite(data, to: sidecarURL(for: document), relatedTo: relatedItem ? document.pdfURL : nil)
            let legacy = Self.legacySidecarURL(forPDF: document.pdfURL)
            if FileManager.default.fileExists(atPath: legacy.path) { try? io.coordinatedDelete(at: legacy) }
        }
    }
}

/// Sidecars that versions before 1.0.11 kept in the app container when the PDF's folder was not granted
/// (`Application Support/Sidecars/<sha256 of the PDF>.excalidraw.json`, plus a path index in `ByPath/`).
/// Nothing is written here any more: opening a PDF moves its markup next to it, and launch housekeeping
/// deletes the rest that hold no markup or belong to no PDF.
public struct LegacyContainerSidecars: Sendable {
    public let directory: URL
    private let io: FileCoordinating

    public init(directory: URL, io: FileCoordinating) {
        self.directory = directory
        self.io = io
    }

    public struct Found: Equatable, Sendable {
        public let data: Data
        /// The container files to delete once the markup is safely next to the PDF.
        public let files: [URL]
        /// Saved for an earlier version of the PDF at the same path (its bytes changed since).
        public let fromEarlierPDFVersion: Bool
    }

    public func sidecarURL(sha256: String) -> URL {
        directory.appendingPathComponent(sha256 + SiblingSidecarStore.legacySuffix, isDirectory: false)
    }

    public var pathIndexDirectory: URL { directory.appendingPathComponent("ByPath", isDirectory: true) }

    public func pathIndexURL(for document: DocumentIdentity) -> URL {
        let pathKey = PathContainment.components(of: document.pdfURL).joined(separator: "/")
        return pathIndexDirectory.appendingPathComponent(PDFFingerprint.sha256Hex(of: Data(pathKey.utf8)) + ".sha256", isDirectory: false)
    }

    /// This PDF's markup in the container: by its current bytes, else through the path index.
    public func find(for document: DocumentIdentity) throws -> Found? {
        let index = pathIndexURL(for: document)
        if let data = try io.coordinatedRead(at: sidecarURL(sha256: document.sha256)) {
            return Found(data: data, files: [sidecarURL(sha256: document.sha256), index], fromEarlierPDFVersion: false)
        }
        guard let pointer = try io.coordinatedRead(at: index) else { return nil }
        let previous = String(decoding: pointer, as: UTF8.self)
        // Only a well-formed hex digest may name a file: the pointer never becomes a path component otherwise.
        guard previous != document.sha256, !previous.isEmpty, previous.allSatisfy(\.isHexDigit) else { return nil }
        guard let data = try io.coordinatedRead(at: sidecarURL(sha256: previous)) else { return nil }
        return Found(data: data, files: [sidecarURL(sha256: previous), index], fromEarlierPDFVersion: true)
    }

    public func remove(_ found: Found) {
        for file in found.files { try? io.coordinatedDelete(at: file) }
        removeDirectoryIfEmpty()
    }

    /// Launch housekeeping: deletes container sidecars that hold no markup, or that no PDF path points to
    /// (copies left behind each time annotating a PDF changed its bytes), index entries whose sidecar is
    /// gone, and the folder itself once it is empty. Returns how many files were deleted.
    @discardableResult
    public func purgeUnneeded() throws -> Int {
        var removed = 0
        var referenced: Set<String> = []
        for entry in try io.coordinatedList(directory: pathIndexDirectory) where entry.pathExtension == "sha256" {
            let sha = (try? io.coordinatedRead(at: entry)).map { String(decoding: $0, as: UTF8.self) } ?? ""
            let valid = !sha.isEmpty && sha.allSatisfy(\.isHexDigit)
            if valid, let data = try? io.coordinatedRead(at: sidecarURL(sha256: sha)), Self.hasMarkup(data) {
                referenced.insert(sha)
            } else if (try? io.coordinatedDelete(at: entry)) != nil {
                removed += 1
            }
        }
        for file in try io.coordinatedList(directory: directory) where file.lastPathComponent.hasSuffix(SiblingSidecarStore.legacySuffix) {
            let sha = String(file.lastPathComponent.dropLast(SiblingSidecarStore.legacySuffix.count))
            if referenced.contains(sha) { continue }
            if (try? io.coordinatedDelete(at: file)) != nil { removed += 1 }
        }
        removeDirectoryIfEmpty()
        return removed
    }

    private func removeDirectoryIfEmpty() {
        let fm = FileManager.default
        if (try? fm.contentsOfDirectory(atPath: pathIndexDirectory.path))?.isEmpty == true { try? fm.removeItem(at: pathIndexDirectory) }
        if let rest = try? fm.contentsOfDirectory(atPath: directory.path), rest.allSatisfy({ $0 == ".DS_Store" }) { try? fm.removeItem(at: directory) }
    }

    /// True when a sidecar holds at least one drawn (not deleted) element. Unreadable JSON counts as
    /// markup, so it is never deleted on a guess.
    public static func hasMarkup(_ data: Data) -> Bool {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return true }
        guard let pages = root["pages"] as? [String: Any] else { return false }
        for case let page as [String: Any] in pages.values {
            for case let element as [String: Any] in page["elements"] as? [Any] ?? [] where element["isDeleted"] as? Bool != true {
                return true
            }
        }
        return false
    }
}

/// Application-container locations, injected so nothing in core or tests hardcodes a user path.
public struct AppDirectories: Sendable {
    public let applicationSupport: URL

    public init(applicationSupport: URL) {
        self.applicationSupport = applicationSupport
    }

    /// Production: the sandbox's Application Support directory, as reported by FileManager.
    public static func system(fileManager: FileManager = .default) throws -> AppDirectories {
        let url = try fileManager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return AppDirectories(applicationSupport: url)
    }

    public var sidecars: URL { applicationSupport.appendingPathComponent("Sidecars", isDirectory: true) }
    public var sidecarHistory: URL { applicationSupport.appendingPathComponent("SidecarHistory", isDirectory: true) }
}
