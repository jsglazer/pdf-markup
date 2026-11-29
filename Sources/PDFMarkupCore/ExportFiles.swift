import Foundation

/// The flattened-export file name comes from the web core (`exportReady.fileName`). It is untrusted:
/// reduce it to one safe path component so a value like `../../x` cannot write outside the export folder.
public enum ExportFileName {
    public static let fallback = "Export.pdf"

    public static func sanitized(_ raw: String) -> String {
        // Drop control characters (including NUL) and treat both separators as path breaks.
        let cleaned = String(raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
        let last = cleaned.split(whereSeparator: { $0 == "/" || $0 == "\\" || $0 == ":" }).last.map(String.init) ?? ""
        let trimmed = last.trimmingCharacters(in: .whitespaces)
        // Empty, "." and ".." — and any name made only of dots — are not usable file names.
        guard !trimmed.isEmpty, !trimmed.allSatisfy({ $0 == "." }) else { return fallback }
        // A leading dot would make a hidden file; keep the name visible.
        let visible = trimmed.hasPrefix(".") ? String(trimmed.drop(while: { $0 == "." })) : trimmed
        return visible.isEmpty ? fallback : String(visible.prefix(200))
    }
}

/// A scratch folder under the temporary directory for files handed to the share sheet / save panel
/// (`tmp/Exports`, `tmp/SidecarExport`). Each new export clears the previous one, the shell removes a
/// file once its share finishes, and `clear()` runs at launch, so these copies are never left to pile up.
public struct ScratchFolder: Sendable {
    public let url: URL

    public init(parent: URL, name: String) {
        url = parent.appendingPathComponent(name, isDirectory: true)
    }

    /// Empties the folder and returns the URL of `fileName` (a single path component) inside it.
    public func freshFile(named fileName: String) throws -> URL {
        clear()
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url.appendingPathComponent(ExportFileName.sanitized(fileName), isDirectory: false)
    }

    /// Deletes one file, only if it lives inside this folder.
    public func remove(_ file: URL) {
        guard PathContainment.isURL(file, inside: url) else { return }
        try? FileManager.default.removeItem(at: file)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: url)
    }
}

/// A loaded PDF and its SHA-256, both produced off the main actor.
public struct LoadedPDF: Sendable {
    public let data: Data
    public let sha256: String
}

/// Reads the PDF with a coordinated read (this is what makes the Dropbox File Provider download an
/// online-only file) under the PDF's security scope, and hashes it — all in a detached task, so neither
/// the download nor hashing a large slide deck stalls the main thread.
public enum PDFLoader {
    public static func load(_ url: URL, io: FileCoordinating) async throws -> LoadedPDF {
        try await Task.detached(priority: .userInitiated) {
            let didStart = url.startAccessingSecurityScopedResource()
            defer { if didStart { url.stopAccessingSecurityScopedResource() } }
            guard let data = try io.coordinatedRead(at: url) else { throw CocoaError(.fileReadNoSuchFile) }
            return LoadedPDF(data: data, sha256: PDFFingerprint.sha256Hex(of: data))
        }.value
    }
}
