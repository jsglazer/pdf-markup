import DevStyleKit
import PDFMarkupCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

@main
struct PDFMarkupApp: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #endif
    @State private var library: LibraryModel?
    @State private var environment: AppEnvironment?
    @State private var startupError: String?
    /// A PDF handed over by Finder / Files ("Open With") before the library finished loading.
    @State private var pendingOpen: URL?

    var body: some Scene {
        WindowGroup {
            Group {
                if let library, let environment {
                    RootView(library: library, environment: environment)
                } else if let startupError {
                    Text("PDF Markup could not start: \(startupError)").padding()
                } else {
                    ProgressView()
                }
            }
            .task {
                guard library == nil else { return }
                do {
                    let env = try AppEnvironment.live()
                    let model = LibraryModel(roots: env.roots, recents: env.recents)
                    environment = env
                    library = model
                    Task { await env.housekeeping() }
                    if let url = pendingOpen {
                        pendingOpen = nil
                        model.open(url)
                    }
                } catch {
                    startupError = error.localizedDescription
                }
            }
            // Open With / double-click / Files "Open in": the system hands the PDF URL here.
            .onOpenURL { url in
                guard url.isFileURL else { return }
                if let library { library.open(url) } else { pendingOpen = url }
            }
            // Reuse the existing window instead of opening a new one for each file (macOS).
            .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
            // DevStyle: the profile for the window's appearance; the window takes that profile's
            // own appearance (one profile picked for both modes).
            .devStyle(PDFStyle.store, requested: nil)
        }
        .handlesExternalEvents(matching: ["*"])
        #if os(macOS)
        .defaultSize(width: 1100, height: 900)
        .commands {
            // View ▸ Style Profile: every profile, light and dark in one list (custom ones too),
            // the one showing checked; picking one shows it in both light and dark mode. While
            // "Follow shared style" is on this changes the style for every app that follows it.
            CommandGroup(after: .toolbar) {
                Divider()
                DSStyleProfileMenu(store: PDFStyle.store)
            }
        }
        #endif
        // File ▸ Print… (⌘P, Update005) and Edit ▸ Find (⌘F / ⌘G / ⇧⌘G, Update006) for the document in the
        // key window, on Mac and on iPad with a keyboard. File ▸ Open… (⌘O), Close Tab (⌘W) and the tab and side-by-side commands (Update007).
        .commands {
            DocumentCommands()
            TabCommands()
        }

        #if os(macOS)
        // Settings ▸ Style: Follow shared style, and one light and one dark profile.
        Settings {
            Form {
                DSStyleSettingsSection(store: PDFStyle.store, appName: "PDF Markup")
            }
            .formStyle(.grouped)
            .frame(width: 460)
            .devStyle(PDFStyle.store, requested: nil)
        }
        #endif
    }
}

/// The window: the Recents home screen when no PDF is open; otherwise the tab bar over one document, or two side by side (Update007). Every open tab stays loaded in `DocumentStore`.
struct RootView: View {
    @Bindable var library: LibraryModel
    @State private var store: DocumentStore
    @Environment(\.scenePhase) private var scenePhase
    /// The DevStyle profile for this window's appearance (see `PDFStyle`).
    @Environment(\.dsTheme) private var dsTheme

    init(library: LibraryModel, environment: AppEnvironment) {
        self.library = library
        _store = State(initialValue: DocumentStore(library: library, environment: environment))
    }

    private var tabs: DocumentTabs { library.tabs }

    var body: some View {
        Group {
            if tabs.isEmpty {
                NavigationStack {
                    HomeView(library: library)
                }
            } else {
                VStack(spacing: 0) {
                    TabBar(library: library)
                    Divider()
                    HStack(spacing: 0) {
                        pane(tabs.mainID)
                        if let side = tabs.sideID {
                            Divider()
                            pane(side)
                        }
                    }
                }
                .navigationTitle(tabs.focused?.pdfURL.lastPathComponent ?? "PDF Markup")
            }
        }
        .modifier(LibraryPresentations(library: library))
        .focusedSceneValue(\.documentCommands, documentTarget)
        .focusedSceneValue(\.tabCommands, tabTarget)
        .onAppear {
            store.setProfileCSS(dsTheme.profile.css)
            store.sync(tabs.tabs)
        }
        .onChange(of: tabs.tabs.map(\.id)) { _, _ in store.sync(tabs.tabs) }
        .onChange(of: tabs.focusedID) { _, id in
            // A tab chosen in the tab bar (or by a command) takes the keyboard once it is on screen.
            Task { @MainActor in store.model(id)?.focusWebView() }
        }
        .onChange(of: dsTheme.profile.css) { _, css in store.setProfileCSS(css) }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background:
                BackgroundFlush.run { await store.didEnterBackground() }
            case .active:
                Task { await store.didBecomeActive() }
            default:
                break
            }
        }
    }

    @ViewBuilder
    private func pane(_ id: UUID?) -> some View {
        Group {
            if let model = store.model(id) {
                DocumentPane(model: model)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        // A new identity per tab: the pane's web view is swapped, never reused under another document.
        .id(id)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .top) {
            // Side by side: a thin accent line marks the pane that menu commands and ⌘W act on.
            if tabs.isSideBySide, id == tabs.focusedID {
                Rectangle().fill(Color.accentColor).frame(height: 2).allowsHitTesting(false)
            }
        }
    }

    /// Print and Find act on the focused tab's document, once it has loaded.
    private var documentTarget: DocumentCommandTarget? {
        guard let model = store.model(tabs.focusedID), model.phase == .ready else { return nil }
        return DocumentCommandTarget(
            printDocument: { model.requestPrint() },
            find: { model.requestFind($0) }
        )
    }

    private var tabTarget: TabCommandTarget {
        let library = library
        return TabCommandTarget(
            hasTabs: !tabs.isEmpty,
            isSideBySide: tabs.isSideBySide,
            sideBySideCandidates: tabs.sideBySideCandidates.map { TabCommandTarget.Item(id: $0.id, name: $0.pdfURL.lastPathComponent) },
            recentFiles: library.recentFiles.map { TabCommandTarget.Recent(url: $0.url, name: $0.displayName) },
            open: { library.requestImport(.pdf) },
            openRecent: { library.open($0) },
            closeTab: { library.tabs.closeFocused() },
            showSideBySide: { library.tabs.showSideBySide(with: $0) },
            toggleSideBySide: { library.tabs.toggleSideBySide() },
            showAdjacentTab: { library.tabs.showAdjacent($0) }
        )
    }
}

#if os(macOS)
/// Cmd-Q with a document open: hold the quit until every open document has flushed and snapshotted
/// (each close is bounded by the bridge controller's flush timeout, so the quit always completes).
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    /// Documents open as tabs inside the window (Update007), so macOS's own window tabs are turned off: no second tab bar and no View ▸ Show Tab Bar.
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let registry = DocumentModel.openDocuments
        guard !registry.isEmpty else { return .terminateNow }
        Task { @MainActor in
            await registry.closeAll()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}
#endif
