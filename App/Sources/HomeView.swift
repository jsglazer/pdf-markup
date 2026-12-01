import DevStyleKit
import PDFMarkupCore
import SwiftUI
import UniformTypeIdentifiers

struct HomeView: View {
    @Bindable var library: LibraryModel
    var body: some View {
        List {
            Section {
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
            } footer: {
                #if os(iOS)
                Text("Markup is saved in a .pdfmarkup file next to each PDF. Grant your slides folder once so the app can write there.")
                #else
                Text("Markup is saved in a .pdfmarkup file next to each PDF, so it syncs and moves with it.")
                #endif
            }

            #if os(iOS)
            if !library.roots.isEmpty {
                Section("Granted folders") {
                    ForEach(library.roots, id: \.self) { root in
                        Label(root.lastPathComponent, systemImage: "folder")
                    }
                }
            }
            #endif

            Section("Recent") {
                if library.recentFiles.isEmpty {
                    Text("No recent files").foregroundStyle(.secondary)
                }
                ForEach(library.recentFiles, id: \.url) { file in
                    Button {
                        library.open(file.url)
                    } label: {
                        Label(file.displayName, systemImage: "doc")
                    }
                    .contextMenu {
                        Button("Remove from Recents", role: .destructive) { library.removeRecent(file) }
                    }
                }
            }
        }
        .navigationTitle("PDF Markup")
        #if os(iOS)
        // iOS has no View menu: the same Style Profile list (built-in profiles) in the toolbar.
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    DSStyleProfileMenu(store: PDFStyle.store)
                } label: {
                    Label("Style Profile", systemImage: "paintpalette")
                }
            }
        }
        #endif
        .onAppear { library.refresh() }
    }
}

/// File picker and prompts live at the navigation root so they work while a document is on screen
/// (attached to HomeView they could not present over a pushed document). One importer only: SwiftUI
/// honours just the last `.fileImporter` on a view.
struct LibraryPresentations: ViewModifier {
    @Bindable var library: LibraryModel

    func body(content: Content) -> some View {
        content
            .fileImporter(isPresented: $library.importing, allowedContentTypes: library.importKind == .pdf ? [.pdf] : [.folder]) { result in
                library.finishImport(result)
            }
            .fileDialogDefaultDirectory(library.importDirectory)
            .alert("Error", isPresented: Binding(get: { library.errorMessage != nil }, set: { if !$0 { library.errorMessage = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(library.errorMessage ?? "")
            }
    }
}
