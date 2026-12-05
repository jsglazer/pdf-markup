import Foundation
import Observation

/// Home-screen state: recent files, granted roots, and folder grants. Lives in the core package (injected
/// stores, no UI) so the grant decisions are unit-tested.
///
/// Opening a PDF never prompts. Markup's sidecar is always saved next to the PDF (Update003 1.0.11): on
/// macOS with no grant at all (`.relatedItem`); on iOS a PDF outside every granted folder opens with
/// `.needsGrant`, and choosing Markup opens the folder picker.
@MainActor
@Observable
public final class LibraryModel {
    public struct OpenRequest: Identifiable, Hashable {
        public let id = UUID()
        public let pdfURL: URL
        public let plan: SidecarAccessPlan
        /// Open straight into Markup: the folder was just granted when Markup was chosen (iOS).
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
    /// The open documents (Update007): tabs, the side-by-side pair, and the focused pane.
    public var tabs = DocumentTabs()
    public var errorMessage: String?

    public enum ImportKind: Sendable { case pdf, folder }
    public var importKind: ImportKind = .pdf
    public var importing = false
    /// Where the importer starts: the PDF's own folder when Markup asks for its folder.
    public private(set) var importDirectory: URL?
    /// The PDF to reopen after a folder grant chosen from Markup.
    private var folderPickReopens: URL?
    /// The reopened PDF goes straight into Markup.
    private var folderPickStartsMarkup = false
    private let relatedItemsAllowed: Bool

    public init(roots: RootFolderStore, recents: RecentFilesStore, relatedItemsAllowed: Bool = SidecarAccessPlanner.platformAllowsRelatedItems) {
        rootStore = roots
        recentStore = recents
        self.relatedItemsAllowed = relatedItemsAllowed
        refresh()
    }

    public func refresh() {
        recentFiles = recentStore.recentFiles()
        roots = rootStore.roots()
    }

    /// Entry point for a PDF chosen in the file importer, the recents list or Finder / Files.
    /// Opens at once in every case; `.needsGrant` (iOS) defers the folder picker to the first Markup.
    /// A PDF already open in a tab is shown there; `reload` (after a folder grant) reopens it in place.
    public func open(_ pdfURL: URL, startInMarkup: Bool = false, reload: Bool = false) {
        rememberRecent(pdfURL)
        let plan = SidecarAccessPlanner.plan(pdfURL: pdfURL, roots: rootStore, relatedItemsAllowed: relatedItemsAllowed)
        tabs.open(OpenRequest(pdfURL: pdfURL, plan: plan, startInMarkup: startInMarkup), replacing: reload || startInMarkup)
    }

    /// - Parameter startsMarkup: the reopened PDF goes straight into Markup.
    public func requestImport(_ kind: ImportKind, reopening pdfURL: URL? = nil, startsMarkup: Bool = false) {
        importKind = kind
        folderPickReopens = kind == .folder ? pdfURL : nil
        folderPickStartsMarkup = kind == .folder && startsMarkup
        importDirectory = kind == .folder ? pdfURL?.deletingLastPathComponent() : nil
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
        case let (.folder, .failure(error)):
            // The folder could not be granted (e.g. a File Provider that blocks folder picks): Markup
            // stays unavailable for this PDF; Reading and Annotate are unaffected.
            if let reopen {
                errorMessage = Self.markupNeedsFolder(reopen) + " (\(error.localizedDescription))"
            }
        case (.pdf, .failure):
            break
        }
    }

    static func markupNeedsFolder(_ pdfURL: URL) -> String {
        "Markup is saved in a file next to “\(pdfURL.lastPathComponent)”, so it needs access to the folder that contains it."
    }

    /// A folder picked in the folder importer (from Markup or the home screen).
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
            let covered = rootStore.root(covering: pdfURL) != nil || relatedItemsAllowed
            if !covered {
                // The granted folder does not contain the PDF: reopen it without Markup.
                errorMessage = Self.markupNeedsFolder(pdfURL) + " “\(folder.lastPathComponent)” does not contain it."
            }
            open(pdfURL, startInMarkup: startInMarkup && covered, reload: true)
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
