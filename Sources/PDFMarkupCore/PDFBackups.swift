import Foundation

/// Copies of PDFs kept by the app, in one folder the user can open (Mac: File ▸ Show PDF Backups; iPad: Files ▸ On My iPad ▸ PDF Markup).
///
/// - `… original …`: the PDF as it was before this session's first save, because every annotation save rewrites the whole file.
/// - `… unsaved annotations …`: the annotated PDF when it could not be written over the original.
public struct PDFBackups: Sendable {
    public static let folderName = "PDF Backups"
    /// Copies are removed after 30 days; originals also go, oldest first, once they total more than 1 GB.
    public static let defaultRetention: TimeInterval = 30 * 24 * 60 * 60
    public static let defaultMaxBytes = 1_000_000_000

    enum Kind: String {
        case original
        case unsaved = "unsaved annotations"
    }

    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    @discardableResult
    func keep(_ data: Data, as kind: Kind, of fileName: String, sha256: String, now: Date = Date()) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var stem = (fileName as NSString).deletingPathExtension
        while stem.decomposedStringWithCanonicalMapping.utf8.count > 150 { stem.removeLast() } // the whole name must stay under 255 bytes
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH.mm.ss"
        let url = directory.appendingPathComponent("\(stem) – \(kind.rawValue) \(formatter.string(from: now)) (\(sha256.prefix(6))).pdf", isDirectory: false)
        try data.write(to: url, options: .atomic)
        return url
    }

    /// Returns the names removed.
    @discardableResult
    public func prune(olderThan maxAge: TimeInterval = defaultRetention, maxBytes: Int = defaultMaxBytes, now: Date = Date()) throws -> [String] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: directory.path) else { return [] }
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey]
        var removed: [String] = []
        var total = 0
        let files = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
            // Only files this app named; anything else in the folder is the user's.
            .filter { $0.lastPathComponent.range(of: #" – (original|unsaved annotations) \d{4}-.*\.pdf$"#, options: .regularExpression) != nil }
            .map { url in (url: url, values: try? url.resourceValues(forKeys: keys)) }
            .sorted { ($0.values?.contentModificationDate ?? .distantPast) > ($1.values?.contentModificationDate ?? .distantPast) }
        for file in files {
            guard let modified = file.values?.contentModificationDate else { continue }
            let isUnsaved = file.url.lastPathComponent.contains(" – \(Kind.unsaved.rawValue) ")
            if !isUnsaved { total += file.values?.fileSize ?? 0 }
            guard now.timeIntervalSince(modified) > maxAge || (!isUnsaved && total > maxBytes) else { continue }
            try fm.removeItem(at: file.url)
            removed.append(file.url.lastPathComponent)
        }
        return removed
    }
}
