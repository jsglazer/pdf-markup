import Foundation

/// Coordinated, atomic file access. Every sidecar, ring and PDF read/write goes through this protocol,
/// and the production implementation routes every call through `NSFileCoordinator` so Dropbox's File
/// Provider (and any other presenter) sees a coordinated access and never reads a half-written file.
public protocol FileCoordinating: Sendable {
    /// Returns nil when the file does not exist.
    func coordinatedRead(at url: URL) throws -> Data?
    /// Atomic write (temp file + rename) under a `.forReplacing` write coordination.
    func coordinatedWrite(_ data: Data, to url: URL, createParentDirectories: Bool) throws
    func coordinatedDelete(at url: URL) throws
    /// Directory listing under a read coordination; empty when the directory does not exist.
    func coordinatedList(directory: URL) throws -> [URL]
    /// Read / write `url` as a *related item* of `primary` (macOS App Sandbox): a sandboxed app that can
    /// open `deck.pdf` may also read and write `deck.<other extension>` beside it, without a folder grant,
    /// when it coordinates through a file presenter naming the PDF as its primary item and declares the
    /// extension with `NSIsRelatedItemType`. `primary == nil` is a plain coordinated access.
    func coordinatedRead(at url: URL, relatedTo primary: URL?) throws -> Data?
    func coordinatedWrite(_ data: Data, to url: URL, relatedTo primary: URL?) throws
    /// Overwrites `url` only if `check` accepts what is there now (nil: no file). Production reads, checks and writes inside one write coordination, so a sync can't land in between.
    func coordinatedUpdate(_ data: Data, at url: URL, check: (Data?) throws -> Void) throws
}

public extension FileCoordinating {
    func coordinatedUpdate(_ data: Data, at url: URL, check: (Data?) throws -> Void) throws {
        try check(coordinatedRead(at: url))
        try coordinatedWrite(data, to: url, createParentDirectories: false)
    }

    func coordinatedRead(at url: URL, relatedTo primary: URL?) throws -> Data? {
        try coordinatedRead(at: url)
    }

    func coordinatedWrite(_ data: Data, to url: URL, relatedTo primary: URL?) throws {
        try coordinatedWrite(data, to: url, createParentDirectories: false)
    }
}

/// The file presenter that makes a sidecar a related item of its PDF (see `FileCoordinating`).
/// `primaryPresentedItemURL` exists only on macOS (it serves the macOS App Sandbox); on iOS there is no
/// related-item mechanism, so `with` runs `body` without a presenter (a plain coordinated access).
enum RelatedItemPresenter {
    /// Runs `body` with the presenter registered, so the sandbox extends the PDF's access to `item`.
    static func with<T>(item: URL, primary: URL?, _ body: (NSFilePresenter?) throws -> T) rethrows -> T {
        #if os(macOS)
        guard let primary else { return try body(nil) }
        let presenter = MacRelatedItemPresenter(item: item, primary: primary)
        NSFileCoordinator.addFilePresenter(presenter)
        defer { NSFileCoordinator.removeFilePresenter(presenter) }
        return try body(presenter)
        #else
        return try body(nil)
        #endif
    }
}

#if os(macOS)
final class MacRelatedItemPresenter: NSObject, NSFilePresenter, @unchecked Sendable {
    let presentedItemURL: URL?
    let primaryPresentedItemURL: URL?
    let presentedItemOperationQueue = OperationQueue()

    init(item: URL, primary: URL) {
        presentedItemURL = item
        primaryPresentedItemURL = primary
    }
}
#endif

public struct CoordinatedFileIO: FileCoordinating {
    public init() {}

    public func coordinatedRead(at url: URL) throws -> Data? {
        try read(at: url, presenter: nil)
    }

    public func coordinatedRead(at url: URL, relatedTo primary: URL?) throws -> Data? {
        try RelatedItemPresenter.with(item: url, primary: primary) { try read(at: url, presenter: $0) }
    }

    public func coordinatedWrite(_ data: Data, to url: URL, relatedTo primary: URL?) throws {
        try RelatedItemPresenter.with(item: url, primary: primary) { try write(data, to: url, createParentDirectories: false, presenter: $0) }
    }

    private func read(at url: URL, presenter: NSFilePresenter?) throws -> Data? {
        var coordinationError: NSError?
        var result: Result<Data?, Error> = .success(nil)
        NSFileCoordinator(filePresenter: presenter).coordinate(readingItemAt: url, options: [], error: &coordinationError) { actualURL in
            do {
                result = .success(try Data(contentsOf: actualURL))
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                result = .success(nil)
            } catch {
                result = .failure(error)
            }
        }
        if let coordinationError {
            if Self.isNoSuchFile(coordinationError) { return nil }
            throw coordinationError
        }
        return try result.get()
    }

    /// True only for Cocoa "no such file" errors. The domain is checked too, so an error from another
    /// domain that happens to use code 4 or 260 is not mistaken for a missing file.
    public static func isNoSuchFile(_ error: NSError) -> Bool {
        error.domain == NSCocoaErrorDomain
            && (error.code == CocoaError.fileReadNoSuchFile.rawValue || error.code == CocoaError.fileNoSuchFile.rawValue)
    }

    public func coordinatedWrite(_ data: Data, to url: URL, createParentDirectories: Bool) throws {
        try write(data, to: url, createParentDirectories: createParentDirectories, presenter: nil)
    }

    private func write(_ data: Data, to url: URL, createParentDirectories: Bool, presenter: NSFilePresenter?) throws {
        var coordinationError: NSError?
        var result: Result<Void, Error> = .success(())
        NSFileCoordinator(filePresenter: presenter).coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError) { actualURL in
            do {
                if createParentDirectories {
                    try FileManager.default.createDirectory(at: actualURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                }
                try Self.replace(actualURL, with: data)
            } catch {
                result = .failure(error)
            }
        }
        if let coordinationError { throw coordinationError }
        try result.get()
    }

    /// Atomic write that keeps the existing file's tags, other extended attributes, creation date and permissions.
    private static func replace(_ url: URL, with data: Data) throws {
        let metadata = FileMetadata(of: url)
        try data.write(to: url, options: [.atomic])
        metadata?.apply(to: url)
    }

    public func coordinatedUpdate(_ data: Data, at url: URL, check: (Data?) throws -> Void) throws {
        var coordinationError: NSError?
        var result: Result<Void, Error> = .success(())
        // `.forMerging`, not `.forReplacing`: the current contents are read, so an online-only file is downloaded first.
        NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: url, options: .forMerging, error: &coordinationError) { actualURL in
            do {
                var current: Data?
                do {
                    current = try Data(contentsOf: actualURL)
                } catch let error as NSError where Self.isNoSuchFile(error) {
                    current = nil
                }
                try check(current)
                try Self.replace(actualURL, with: data)
            } catch {
                result = .failure(error)
            }
        }
        if let coordinationError {
            if Self.isNoSuchFile(coordinationError) { try check(nil) }
            throw coordinationError
        }
        try result.get()
    }

    public func coordinatedDelete(at url: URL) throws {
        var coordinationError: NSError?
        var result: Result<Void, Error> = .success(())
        NSFileCoordinator(filePresenter: nil).coordinate(writingItemAt: url, options: .forDeleting, error: &coordinationError) { actualURL in
            do {
                try FileManager.default.removeItem(at: actualURL)
            } catch let error as CocoaError where error.code == .fileNoSuchFile {
                result = .success(())
            } catch {
                result = .failure(error)
            }
        }
        if let coordinationError { throw coordinationError }
        try result.get()
    }

    public func coordinatedList(directory: URL) throws -> [URL] {
        var coordinationError: NSError?
        var result: Result<[URL], Error> = .success([])
        NSFileCoordinator(filePresenter: nil).coordinate(readingItemAt: directory, options: [], error: &coordinationError) { actualURL in
            do {
                result = .success(try FileManager.default.contentsOfDirectory(at: actualURL, includingPropertiesForKeys: nil))
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                result = .success([])
            } catch {
                result = .failure(error)
            }
        }
        if let coordinationError {
            if Self.isNoSuchFile(coordinationError) { return [] }
            throw coordinationError
        }
        return try result.get()
    }
}
