import Foundation

/// D8: a ring of the last N (default 5) sidecar versions per document, in
/// `Application Support/SidecarHistory/<sha256>/NNNNNNNN.json`. Ordering comes from a monotonically
/// increasing sequence number in the file name — no clock dependence.
public struct SidecarVersionRing: Sendable {
    public static let defaultCapacity = 5

    public let directory: URL
    public let capacity: Int
    private let io: FileCoordinating

    public init(directory: URL, io: FileCoordinating, capacity: Int = SidecarVersionRing.defaultCapacity) {
        self.directory = directory
        self.io = io
        self.capacity = max(1, capacity)
    }

    private func folder(for sha256: String) -> URL {
        directory.appendingPathComponent(sha256, isDirectory: true)
    }

    /// Entries oldest → newest.
    public func entries(for sha256: String) throws -> [URL] {
        try io.coordinatedList(directory: folder(for: sha256))
            .filter { $0.pathExtension == "json" && Self.sequence(of: $0) != nil }
            .sorted { (Self.sequence(of: $0) ?? 0) < (Self.sequence(of: $1) ?? 0) }
    }

    /// Adds a version unless it is byte-identical to the newest entry; prunes to `capacity`.
    /// Returns true when a new entry was written.
    @discardableResult
    public func push(_ data: Data, for sha256: String) throws -> Bool {
        let didStart = directory.startAccessingSecurityScopedResource() // container URL: no-op, kept balanced
        defer { if didStart { directory.stopAccessingSecurityScopedResource() } }
        let existing = try entries(for: sha256)
        if let newest = existing.last, try io.coordinatedRead(at: newest) == data {
            markUsed(sha256)
            return false
        }
        let next = (existing.last.flatMap(Self.sequence(of:)) ?? 0) + 1
        let url = folder(for: sha256).appendingPathComponent(String(format: "%08d.json", next), isDirectory: false)
        try io.coordinatedWrite(data, to: url, createParentDirectories: true)
        let all = existing + [url]
        for stale in all.dropLast(capacity) {
            try io.coordinatedDelete(at: stale)
        }
        markUsed(sha256)
        return true
    }

    /// Bumps the folder's modification date so a document that is opened but not edited still counts as
    /// in use for `pruneDocuments`.
    private func markUsed(_ sha256: String) {
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: folder(for: sha256).path)
    }

    /// Removes the history folders of documents not used for `maxAge` (by folder modification date), so
    /// `SidecarHistory/` does not grow forever with every distinct PDF version ever opened. Folders named
    /// in `keeping` (documents open right now) are never removed. Returns the removed folder names.
    @discardableResult
    public func pruneDocuments(unusedFor maxAge: TimeInterval, now: Date = Date(), keeping: Set<String> = []) throws -> [String] {
        let didStart = directory.startAccessingSecurityScopedResource() // container URL: no-op, kept balanced
        defer { if didStart { directory.stopAccessingSecurityScopedResource() } }
        var removed: [String] = []
        for folder in try io.coordinatedList(directory: directory) {
            let values = try? folder.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
            guard values?.isDirectory == true, !keeping.contains(folder.lastPathComponent) else { continue }
            guard let modified = values?.contentModificationDate, now.timeIntervalSince(modified) > maxAge else { continue }
            try io.coordinatedDelete(at: folder)
            removed.append(folder.lastPathComponent)
        }
        return removed.sorted()
    }

    /// Default retention for `pruneDocuments`: 90 days without opening the document.
    public static let defaultRetention: TimeInterval = 90 * 24 * 60 * 60

    public func versions(for sha256: String) throws -> [Data] {
        try entries(for: sha256).compactMap { try io.coordinatedRead(at: $0) }
    }

    private static func sequence(of url: URL) -> Int? {
        Int(url.deletingPathExtension().lastPathComponent)
    }
}
