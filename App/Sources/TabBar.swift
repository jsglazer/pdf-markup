import DevStyleKit
import PDFMarkupCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The tab bar over the documents (Update007): one tab per open PDF, the focused one highlighted and the one in the other pane (side by side) marked. Click a tab to show it in the focused pane; × or ⌘W closes it; its context menu puts it side by side; drag it onto another tab to reorder (Update009). The + menu opens another PDF.
struct TabBar: View {
    @Bindable var library: LibraryModel

    var body: some View {
        HStack(spacing: 4) {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        ForEach(library.tabs.tabs) { tab in
                            TabItem(library: library, tab: tab).id(tab.id)
                        }
                    }
                    .padding(.vertical, 3)
                }
                .onChange(of: library.tabs.focusedID) { _, id in
                    if let id { withAnimation { proxy.scrollTo(id) } }
                }
            }
            Menu {
                OpenMenuItems(library: library)
            } label: {
                Image(systemName: "plus")
            }
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Open another PDF")
            .accessibilityLabel("Open PDF")
        }
        .padding(.horizontal, 6)
        .background(.bar)
    }
}

private struct TabItem: View {
    @Bindable var library: LibraryModel
    let tab: LibraryModel.OpenRequest
    @State private var hovering = false
    /// Another tab is being dragged over this one (Update009).
    @State private var dropTargeted = false

    private var tabs: DocumentTabs { library.tabs }
    private var isFocused: Bool { tabs.focusedID == tab.id }
    /// Showing in the other pane of a side-by-side pair.
    private var isInOtherPane: Bool { tabs.isVisible(tab.id) && !isFocused }

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "doc.richtext").imageScale(.small).foregroundStyle(.secondary)
            Text(tab.pdfURL.deletingPathExtension().lastPathComponent)
                .lineLimit(1)
                .truncationMode(.middle)
                .font(.callout)
                .fontWeight(isFocused ? .semibold : .regular)
            Button {
                library.tabs.close(tab.id)
            } label: {
                Image(systemName: "xmark").imageScale(.small)
            }
            .buttonStyle(.plain)
            .opacity(isFocused || hovering ? 1 : 0.45)
            .help("Close Tab")
            .accessibilityLabel("Close \(tab.pdfURL.lastPathComponent)")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .frame(minWidth: 90, maxWidth: 220)
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(isFocused ? Color.accentColor.opacity(0.22) : isInOtherPane ? Color.secondary.opacity(0.16) : hovering ? Color.secondary.opacity(0.08) : .clear)
        )
        .overlay(alignment: .leading) {
            if dropTargeted {
                Capsule().fill(Color.accentColor).frame(width: 3).padding(.vertical, 2)
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: 6))
        .onTapGesture { library.tabs.show(tab.id) }
        // Drag to reorder (Update009): the dragged tab takes this tab's place.
        .draggable(tab.id.uuidString) {
            Text(tab.pdfURL.deletingPathExtension().lastPathComponent)
                .font(.callout)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.accentColor.opacity(0.22)))
        }
        .dropDestination(for: String.self) { items, _ in
            guard let dragged = items.first.flatMap(UUID.init(uuidString:)), library.tabs.tab(dragged) != nil, dragged != tab.id else { return false }
            withAnimation(.easeInOut(duration: 0.15)) { library.tabs.move(dragged, to: tab.id) }
            return true
        } isTargeted: { dropTargeted = $0 }
        .onHover { hovering = $0 }
        .help(tab.pdfURL.path)
        .accessibilityAddTraits(isFocused ? [.isButton, .isSelected] : .isButton)
        .contextMenu {
            if !isFocused, let focused = tabs.focused {
                Button("Show Side by Side with “\(focused.pdfURL.lastPathComponent)”") {
                    library.tabs.showSideBySide(with: tab.id)
                }
            }
            if tabs.isSideBySide {
                Button("Show One Document") { library.tabs.showSinglePane() }
            }
            Divider()
            Button("Close Tab") { library.tabs.close(tab.id) }
            Button("Close Other Tabs") { library.tabs.closeOthers(than: tab.id) }
                .disabled(tabs.tabs.count < 2)
        }
    }
}

/// Open PDF…, the recent files, and (iOS) folder access and the style profile: the tab bar's + menu.
private struct OpenMenuItems: View {
    @Bindable var library: LibraryModel

    var body: some View {
        Button {
            library.requestImport(.pdf)
        } label: {
            Label("Open PDF…", systemImage: "doc.richtext")
        }
        #if os(iOS)
        Button {
            library.requestImport(.folder)
        } label: {
            Label("Grant Folder Access…", systemImage: "folder.badge.plus")
        }
        #endif
        if !library.recentFiles.isEmpty {
            Section("Recent") {
                ForEach(library.recentFiles, id: \.url) { file in
                    Button(file.displayName) { library.open(file.url) }
                }
            }
        }
        #if os(iOS)
        // iOS has no View menu: the Style Profile list, as on the home screen.
        Menu {
            DSStyleProfileMenu(store: PDFStyle.store)
        } label: {
            Label("Style Profile", systemImage: "paintpalette")
        }
        #endif
    }
}

// MARK: Menu commands

/// What the tab commands act on: the key window's tabs (published by `RootView`).
struct TabCommandTarget {
    struct Item: Identifiable {
        let id: UUID
        let name: String
    }

    struct Recent: Identifiable {
        let url: URL
        let name: String
        var id: URL { url }
    }

    let hasTabs: Bool
    let isSideBySide: Bool
    let sideBySideCandidates: [Item]
    let recentFiles: [Recent]
    let open: @MainActor () -> Void
    let openRecent: @MainActor (URL) -> Void
    let closeTab: @MainActor () -> Void
    let showSideBySide: @MainActor (UUID) -> Void
    let toggleSideBySide: @MainActor () -> Void
    let showAdjacentTab: @MainActor (Int) -> Void
}

struct TabCommandTargetKey: FocusedValueKey {
    typealias Value = TabCommandTarget
}

extension FocusedValues {
    var tabCommands: TabCommandTarget? {
        get { self[TabCommandTargetKey.self] }
        set { self[TabCommandTargetKey.self] = newValue }
    }
}

/// File ▸ Open… (⌘O) and Open Recent, File ▸ Close Tab (⌘W; with no tab open on Mac it closes the window), and View ▸ side-by-side and next / previous tab (Update007). The page passes these keys on to the menu (it never handles them), so they work with the document focused too.
struct TabCommands: Commands {
    @FocusedValue(\.tabCommands) private var target

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("Open…") { target?.open() }
                .keyboardShortcut("o", modifiers: .command)
                .disabled(target == nil)
            Menu("Open Recent") {
                ForEach(target?.recentFiles ?? []) { file in
                    Button(file.name) { target?.openRecent(file.url) }
                }
            }
            .disabled(target?.recentFiles.isEmpty ?? true)
        }
        CommandGroup(replacing: .saveItem) {
            Button("Close Tab") { closeTab() }
                .keyboardShortcut("w", modifiers: .command)
                .disabled(!canCloseTab)
            #if os(macOS)
            Button("Close Window") { NSApp.keyWindow?.performClose(nil) }
                .keyboardShortcut("w", modifiers: [.command, .shift])
            #endif
        }
        CommandGroup(after: .sidebar) {
            Button(target?.isSideBySide == true ? "Show One Document" : "Show Side by Side") { target?.toggleSideBySide() }
                .keyboardShortcut("s", modifiers: [.command, .option])
                .disabled(!(target?.isSideBySide == true || (target?.sideBySideCandidates.isEmpty == false)))
            Menu("Show Side by Side With") {
                ForEach(target?.sideBySideCandidates ?? []) { item in
                    Button(item.name) { target?.showSideBySide(item.id) }
                }
            }
            .disabled(target?.sideBySideCandidates.isEmpty ?? true)
            Button("Show Next Tab") { target?.showAdjacentTab(1) }
                .keyboardShortcut(.tab, modifiers: .control)
                .disabled(target?.hasTabs != true)
            Button("Show Previous Tab") { target?.showAdjacentTab(-1) }
                .keyboardShortcut(.tab, modifiers: [.control, .shift])
                .disabled(target?.hasTabs != true)
            Divider()
        }
    }

    private var canCloseTab: Bool {
        #if os(macOS)
        true // with no tab open, ⌘W closes the window as usual
        #else
        target?.hasTabs == true
        #endif
    }

    private func closeTab() {
        if let target, target.hasTabs {
            target.closeTab()
        } else {
            #if os(macOS)
            NSApp.keyWindow?.performClose(nil)
            #endif
        }
    }
}
