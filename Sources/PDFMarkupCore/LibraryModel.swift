import Foundation
import Observation

/// Home-screen state: recent files, granted roots, and the D2 "grant this folder?" decisions. Lives in the
/// core package (injected stores, no UI) so the grant / decline / relink decisions are unit-tested.
///
/// Update003: opening a PDF never prompts. A PDF outside every granted folder opens with the plan
/// `.needsGrant`; the document asks only when Markup (Excalidraw) is first chosen, since that is the only
/// mode that writes a sidecar.
@MainActor
@Observable
public final class LibraryModel {
    public struct OpenRequest: Identifiable, Hashable {
        public let id = UUID()
        public let pdfURL: URL
        public let plan: SidecarAccessPlan
        /// Open straight into Markup: the folder was just granted from the document's Markup prompt.
        public let startInMarkup: Bool

        public init(pdfURL: URL, plan: SidecarAccessPlan, startInMarkup: Bool = false) {
            self.pdfURL = pdfURL
            self.plan = plan
            self.startInMarkup = startInMarkup
        }

        public static func == (a: OpenRequest, b: OpenRequest) -> Bool { a.id == b.id }
        public func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }

    @ObservationIgnored private let rootStore: RootFolderStore
    @ObservationIgnored private let recentStore: RecentFilesStore
    public private(set) var recentFiles: [RecentFile] = []
    public private(set) var roots: [URL] = []
    public var openDocument: OpenRequest?
    public var errorMessage: String?

    public enum ImportKind: Sendable { case pdf, folder }
    public var importKind: ImportKind = .pdf
    public var importing = false
    /// The PDF to reopen after a folder grant (the Markup prompt or the Relink badge).
    private var folderPickReopens: URL?
    /// The reopened PDF goes straight into Markup (the grant came from the Markup prompt).
    private var folderPickStartsMarkup = false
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
    /// Opens at once in every case; `.needsGrant` defers the folder question to the first Markup.
    public func open(_ pdfURL: URL, startInMarkup: Bool = false) {
        rememberRecent(pdfURL)
        let plan = SidecarAccessPlanner.plan(pdfURL: pdfURL, roots: rootStore, userDeclinedGrant: declined.contains(pdfURL.path))
        openDocument = OpenRequest(pdfURL: pdfURL, plan: plan, startInMarkup: startInMarkup)
    }

    /// - Parameter startsMarkup: the reopened PDF goes straight into Markup (the Markup prompt).
    public func requestImport(_ kind: ImportKind, reopening pdfURL: URL? = nil, startsMarkup: Bool = false) {
        importKind = kind
        folderPickReopens = kind == .folder ? pdfURL : nil
        folderPickStartsMarkup = kind == .folder && startsMarkup
        importing = true
    }

    public func finishImport(_ result: Result<URL, Error>) {
        let reopen = folderPickReopens
        let startsMarkup = folderPickStartsMarkup
        folderPickReopens = nil
        folderPickStartsMarkup = false
        switch (importKind, result) {
        case let (.pdf, .success(url)):
            open(url)
        case let (.folder, .success(folder)):
            grantRoot(folder, reopening: reopen, startInMarkup: startsMarkup)
        case (.folder, .failure):
            // D2: the folder could not be granted (e.g. a File Provider that blocks folder picks).
            if let reopen {
                declined.insert(reopen.path)
                openDocument = OpenRequest(pdfURL: reopen, plan: .fallback, startInMarkup: startsMarkup)
            }
        case (.pdf, .failure):
            break
        }
    }

    /// D2: the user answered "Not Now" to the Markup prompt — mark up anyway with the fallback store, and
    /// do not ask again for this PDF until the app is relaunched.
    public func declineGrant(for pdfURL: URL) {
        declined.insert(pdfURL.path)
    }

    public func hasDeclinedGrant(for pdfURL: URL) -> Bool {
        declined.contains(pdfURL.path)
    }

    /// A folder picked in the folder importer (from the Markup prompt, the Relink badge, or Settings).
    public func grantRoot(_ folder: URL, reopening pdfURL: URL?, startInMarkup: Bool = false) {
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
            open(pdfURL, startInMarkup: startInMarkup)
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
