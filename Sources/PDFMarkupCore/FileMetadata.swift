import Foundation

/// What an atomic write loses, because it puts a new file in the old one's place: Finder tags, comments and other extended attributes, the creation date and the permissions. Captured before the write and put back after it, best effort.
struct FileMetadata {
    private var attributes: [(name: String, value: Data)] = []
    private var creationDate: Date?
    private var permissions: Any?

    /// Set by the system for each file, not by the user or another app.
    private static let systemOwned = ["com.apple.provenance", "com.apple.quarantine", "com.apple.macl", "com.apple.fileprovider", "com.apple.file-provider"]

    /// nil when there is no file at `url`.
    init?(of url: URL) {
        guard let info = try? FileManager.default.attributesOfItem(atPath: url.path) else { return nil }
        creationDate = info[.creationDate] as? Date
        permissions = info[.posixPermissions]
        let size = listxattr(url.path, nil, 0, 0)
        guard size > 0 else { return }
        var names = [UInt8](repeating: 0, count: size)
        let read = names.withUnsafeMutableBytes { listxattr(url.path, $0.baseAddress?.assumingMemoryBound(to: CChar.self), size, 0) }
        guard read > 0 else { return }
        for part in names.prefix(read).split(separator: 0) {
            let name = String(decoding: part, as: UTF8.self)
            guard !Self.systemOwned.contains(where: name.hasPrefix) else { continue }
            let length = getxattr(url.path, name, nil, 0, 0, 0)
            guard length >= 0 else { continue }
            var value = Data(count: length)
            let got = value.withUnsafeMutableBytes { getxattr(url.path, name, $0.baseAddress, length, 0, 0) }
            if got == length { attributes.append((name, value)) }
        }
    }

    func apply(to url: URL) {
        for (name, value) in attributes {
            _ = value.withUnsafeBytes { setxattr(url.path, name, $0.baseAddress, value.count, 0, 0) }
        }
        var restored: [FileAttributeKey: Any] = [:]
        if let creationDate { restored[.creationDate] = creationDate }
        if let permissions { restored[.posixPermissions] = permissions }
        try? FileManager.default.setAttributes(restored, ofItemAtPath: url.path)
    }
}
