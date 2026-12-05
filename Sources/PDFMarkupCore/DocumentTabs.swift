import Foundation

/// The open documents of a window (Update007): an ordered tab list, the tab in the main pane, an optional second tab shown beside it (side by side), and which of the two panes has focus. A value type with no UI, so every tab rule is unit-tested; `LibraryModel` owns one and the app draws it.
///
/// Rules:
/// - A PDF is open in at most one tab (two sessions on one sidecar would overwrite each other's saves): opening it again shows its tab.
/// - A new or chosen tab shows in the pane that has focus. The two panes never show the same tab.
/// - Closing a pane's tab shows the most recently used tab that is not in the other pane; with none left, the other pane takes the whole window.
public struct DocumentTabs: Equatable {
    public enum Pane: Sendable { case main, side }

    public private(set) var tabs: [LibraryModel.OpenRequest] = []
    /// The tab in the main (left) pane; nil only when no tab is open.
    public private(set) var mainID: UUID?
    /// The tab in the side (right) pane, or nil when one document fills the window.
    public private(set) var sideID: UUID?
    /// The pane that has focus: menu commands and ⌘W act on its tab.
    public private(set) var focusedPane: Pane = .main
    /// Tab ids, most recently focused first.
    private var recent: [UUID] = []

    public init() {}

    public var isEmpty: Bool { tabs.isEmpty }
    public var isSideBySide: Bool { sideID != nil }

    /// The tab with focus (the one ⌘W closes).
    public var focusedID: UUID? { focusedPane == .side ? sideID ?? mainID : mainID }
    public var focused: LibraryModel.OpenRequest? { focusedID.flatMap(tab) }

    public func tab(_ id: UUID) -> LibraryModel.OpenRequest? { tabs.first { $0.id == id } }

    /// The open tab for this PDF, compared by standardized file path.
    public func tab(for pdfURL: URL) -> LibraryModel.OpenRequest? {
        let path = Self.key(pdfURL)
        return tabs.first { Self.key($0.pdfURL) == path }
    }

    /// Whether `id` is on screen (in either pane).
    public func isVisible(_ id: UUID) -> Bool { id == mainID || id == sideID }

    static func key(_ url: URL) -> String { url.standardizedFileURL.resolvingSymlinksInPath().path }

    // MARK: Opening

    /// Opens `request` in a new tab after the focused one and shows it in the focused pane. A PDF that is already open is not opened twice: its tab is shown, or replaced by `request` when `replacing` (the same PDF reopened with a new folder grant or straight into Markup).
    public mutating func open(_ request: LibraryModel.OpenRequest, replacing: Bool = false) {
        if let existing = tab(for: request.pdfURL) {
            if replacing {
                replace(existing.id, with: request)
            } else {
                show(existing.id)
            }
            return
        }
        let index = focusedID.flatMap { id in tabs.firstIndex { $0.id == id } }.map { $0 + 1 } ?? tabs.endIndex
        tabs.insert(request, at: index)
        show(request.id)
    }

    /// Puts `request` in place of tab `id` (same position, same pane).
    public mutating func replace(_ id: UUID, with request: LibraryModel.OpenRequest) {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[index] = request
        if mainID == id { mainID = request.id }
        if sideID == id { sideID = request.id }
        recent = recent.map { $0 == id ? request.id : $0 }
    }

    // MARK: Showing and focus

    /// Shows tab `id` (a click on it in the tab bar). A tab already in a pane gets the focus; any other tab replaces the focused pane's tab.
    public mutating func show(_ id: UUID) {
        guard tab(id) != nil else { return }
        if id == mainID {
            focusedPane = .main
        } else if id == sideID {
            focusedPane = .side
        } else if focusedPane == .side, sideID != nil {
            sideID = id
        } else {
            mainID = id
            focusedPane = .main
        }
        touch(id)
    }

    /// The user clicked into a pane's document.
    public mutating func focus(_ id: UUID) {
        if id == mainID { focusedPane = .main } else if id == sideID { focusedPane = .side } else { return }
        touch(id)
    }

    /// Next / previous tab in tab-bar order, wrapping around.
    public mutating func showAdjacent(_ step: Int) {
        guard let current = focusedID, let index = tabs.firstIndex(where: { $0.id == current }), tabs.count > 1 else { return }
        var next = index
        repeat {
            next = (next + step + tabs.count) % tabs.count
        } while tabs[next].id == (focusedPane == .main ? sideID : mainID) && next != index
        if next != index { show(tabs[next].id) }
    }

    // MARK: Reordering

    /// Drag to reorder (Update009): moves tab `id` to the position of tab `target`; the tabs between shift over by one. Panes and focus are unchanged.
    public mutating func move(_ id: UUID, to target: UUID) {
        guard id != target, let from = tabs.firstIndex(where: { $0.id == id }), let to = tabs.firstIndex(where: { $0.id == target }) else { return }
        let tab = tabs.remove(at: from)
        tabs.insert(tab, at: to)
    }

    // MARK: Side by side

    /// The focused tab on the left and `id` on the right.
    public mutating func showSideBySide(with id: UUID) {
        guard let current = focusedID, id != current, tab(id) != nil else { return }
        mainID = current
        sideID = id
        focusedPane = .main
        touch(id)
        touch(current)
    }

    /// One pane again, showing the focused tab.
    public mutating func showSinglePane() {
        guard sideID != nil else { return }
        mainID = focusedID
        sideID = nil
        focusedPane = .main
    }

    /// ⌥⌘S: back to one pane, or side by side with the tab used before the focused one.
    public mutating func toggleSideBySide() {
        if isSideBySide {
            showSinglePane()
        } else if let other = recent.first(where: { $0 != focusedID }) {
            showSideBySide(with: other)
        }
    }

    /// The tabs that can be put beside the focused one.
    public var sideBySideCandidates: [LibraryModel.OpenRequest] {
        tabs.filter { $0.id != focusedID }
    }

    // MARK: Closing

    /// Closes tab `id`. Returns the closed tab, or nil if there was none.
    @discardableResult
    public mutating func close(_ id: UUID) -> LibraryModel.OpenRequest? {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return nil }
        let closed = tabs.remove(at: index)
        recent.removeAll { $0 == id }
        if id == sideID {
            sideID = nil
            focusedPane = .main
        } else if id == mainID {
            if let replacement = recent.first(where: { $0 != sideID }) ?? tabs.first(where: { $0.id != sideID })?.id {
                mainID = replacement
            } else {
                mainID = sideID // the side pane's tab takes the window
                sideID = nil
            }
            focusedPane = .main
        }
        if tabs.isEmpty {
            mainID = nil
            sideID = nil
        }
        return closed
    }

    /// Closes the focused tab (⌘W).
    @discardableResult
    public mutating func closeFocused() -> LibraryModel.OpenRequest? {
        guard let id = focusedID else { return nil }
        return close(id)
    }

    /// Closes every tab except `id`.
    public mutating func closeOthers(than id: UUID) {
        for other in tabs.map(\.id) where other != id { close(other) }
        show(id)
    }

    private mutating func touch(_ id: UUID) {
        recent.removeAll { $0 == id }
        recent.insert(id, at: 0)
    }
}
