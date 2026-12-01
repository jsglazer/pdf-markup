import Foundation

/// How a PDF's sidecar (`deck.pdfmarkup`, always next to the PDF) is reached.
public enum SidecarAccessPlan: Equatable, Sendable {
    /// A granted root folder covers the PDF.
    case sibling(root: URL)
    /// macOS: no root covers the PDF, but the sandbox lets the app use the sidecar as a related item of
    /// the PDF it opened. No prompt.
    case relatedItem
    /// iOS: no root covers the PDF and iOS has no related items. Choosing Markup opens the folder picker
    /// at `suggestedFolder`; until a folder is granted, Markup is not available.
    case needsGrant(suggestedFolder: URL)
}

public enum SidecarAccessPlanner {
    /// - Parameter relatedItemsAllowed: true on macOS (App Sandbox related items), false on iOS.
    public static func plan(pdfURL: URL, roots: RootFolderStore, relatedItemsAllowed: Bool) -> SidecarAccessPlan {
        if let root = roots.root(covering: pdfURL) { return .sibling(root: root) }
        if relatedItemsAllowed { return .relatedItem }
        return .needsGrant(suggestedFolder: pdfURL.deletingLastPathComponent())
    }

    #if os(macOS)
    public static let platformAllowsRelatedItems = true
    #else
    public static let platformAllowsRelatedItems = false
    #endif
}
