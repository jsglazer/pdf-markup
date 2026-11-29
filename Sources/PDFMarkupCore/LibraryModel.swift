import Foundation
import Observation

/// Home-screen state: recent files, granted roots, and the D2 "grant this folder?" flow. Lives in the
/// core package (injected stores, no UI) so the grant / decline / relink decisions are unit-tested.
@MainActor
@Observable
public final class LibraryModel {
    public struct GrantPrompt: Identifiable, Equatable {
        public let id = UUID()
        public let pdfURL: URL
        public let folder: URL
    }

    public struct OpenRequest: Identifiable, Hashable {
        public let id = UUID()
        public let pdfURL: URL
        public let plan: SidecarAccessPlan

        public static func == (a: OpenRequest, b: OpenRequest) -> Bool { a.id == b.id }
        public func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }

    @ObservationIgnored private let rootStore: RootFolderStore
    @ObservationIgnored private let recentStore: RecentFilesStore
    public private(set) var recentFiles: [RecentFile] = []
    public private(set) var roots: [URL] = []
    public var grantPrompt: GrantPrompt?
    public var openDocument: OpenRequest?
    public var errorMessage: String?

    public enum ImportKind: Sendable { case pdf, folder }
    public var importKind: ImportKind = .pdf
    public var importing = false
    /// The PDF to reopen after a folder grant (D2 prompt or the Relink badge).
    private var folderPickReopens: URL?
    /// PDFs whose folder grant the user declined this launch (D2 → fallback store).
    private var declined: Set<String> = []

    public init(roots: RootFolderStore, recents: RecentFilesStore) {
        rootStore = roots
        recentStore = recents
        refresh()
    }

    public func refresh() {
        recentFiles = recentStore.recentFiles()
        roots = rootStore.roots()
    }

    /// Entry point for a PDF chosen in the file importer or the recents list.
    public func open(_ pdfURL: URL) {
        rememberRecent(pdfURL)
        let plan = SidecarAccessPlanner.plan(pdfURL: pdfURL, roots: rootStore, userDeclinedGrant: declined.contains(pdfURL.path))
        switch plan {
        case let .needsGrant(folder):
            grantPrompt = GrantPrompt(pdfURL: pdfURL, folder: folder)
        case .sibling, .fallback:
            openDocument = OpenRequest(pdfURL: pdfURL, plan: plan)
        }
    }

    public func requestImport(_ kind: ImportKind, reopening pdfURL: URL? = nil) {
        grantPrompt = nil
        importKind = kind
        folderPickReopens = kind == .folder ? pdfURL : nil
        importing = true
    }

    public func finishImport(_ result: Result<URL, Error>) {
        let reopen = folderPickReopens
        folderPickReopens = nil
        switch (importKind, result) {
        case let (.pdf, .success(url)):
            open(url)
        case let (.folder, .success(folder)):
            grantRoot(folder, reopening: reopen)
        case (.folder, .failure):
            // D2: the folder could not be granted (e.g. a File Provider that blocks folder picks).
            if let reopen {
                declined.insert(reopen.path)
                openDocument = OpenRequest(pdfURL: reopen, plan: .fallback)
            }
        case (.pdf, .failure):
            break
        }
    }

    /// D2: user declined to grant the PDF's folder — annotate anyway with the fallback store.
    public func declineGrant() {
        guard let prompt = grantPrompt else { return }
        grantPrompt = nil
        declined.insert(prompt.pdfURL.path)
        openDocument = OpenRequest(pdfURL: prompt.pdfURL, plan: .fallback)
    }

    /// A folder picked in the folder importer (from the D2 prompt, the Relink badge, or Settings).
    public func grantRoot(_ folder: URL, reopening pdfURL: URL?) {
        do {
            let didStart = folder.startAccessingSecurityScopedResource()
            defer { if didStart { folder.stopAccessingSecurityScopedResource() } }
            try rootStore.addRoot(folder)
        } catch {
            errorMessage = "Could not keep access to \(folder.lastPathComponent): \(error.localizedDescription)"
        }
        refresh()
        if let pdfURL {
            if rootStore.root(covering: pdfURL) == nil {
                // The granted folder does not contain the PDF (or the grant failed): D2 → fallback.
                declined.insert(pdfURL.path)
            }
            open(pdfURL)
        }
    }

    private func rememberRecent(_ pdfURL: URL) {
        let didStart = pdfURL.startAccessingSecurityScopedResource()
        defer { if didStart { pdfURL.stopAccessingSecurityScopedResource() } }
        try? recentStore.add(pdfURL)
        recentFiles = recentStore.recentFiles()
    }

    public func removeRecent(_ file: RecentFile) {
        recentStore.remove(file.url)
        refresh()
    }
}
