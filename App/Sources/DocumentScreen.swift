import DevStyleKit
import PDFMarkupCore
import SwiftUI
import WebKit

/// One document in a pane of the window (Update007). The `DocumentModel` belongs to `DocumentStore` and lives as long as its tab, so switching tabs never reloads a document; this view only shows it.
struct DocumentPane: View {
    let model: DocumentModel

    var body: some View {
        switch model.phase {
        case .loading:
            VStack(spacing: 12) {
                ProgressView()
                Text("Opening \(model.displayName)…")
                Text("Files stored online-only are downloaded first.").font(.footnote).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case let .failed(message):
            ContentUnavailableView("Could not open this PDF", systemImage: "exclamationmark.triangle", description: Text(message))
        case .ready:
            VStack(spacing: 0) {
                if let webView = model.webView {
                    // Inside the bottom safe area: the page's status bar (Update007) stays clear of the iPad home indicator.
                    WebViewContainer(webView: webView)
                }
            }
            .exportPresenter(file: Binding(get: { model.exportedFile }, set: { if $0 == nil { model.finishedSharingExport() } }))
            .alert("Problem", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(model.alertMessage ?? "")
            }
        }
    }
}

/// The documents open in the window: one `DocumentModel` per tab, created when the tab opens and closed (flushed, snapshotted) when it closes. `sync` follows `LibraryModel.tabs`.
@MainActor
@Observable
final class DocumentStore {
    private(set) var models: [UUID: DocumentModel] = [:]
    @ObservationIgnored private let library: LibraryModel
    @ObservationIgnored private let environment: AppEnvironment
    @ObservationIgnored private var profileCSS = ""

    init(library: LibraryModel, environment: AppEnvironment) {
        self.library = library
        self.environment = environment
    }

    func model(_ id: UUID?) -> DocumentModel? { id.flatMap { models[$0] } }

    /// Opens a model for each new tab and closes the model of each tab that is gone (closed, or replaced by a reopen after a folder grant).
    func sync(_ tabs: [LibraryModel.OpenRequest]) {
        let ids = Set(tabs.map(\.id))
        for (id, model) in models where !ids.contains(id) {
            models[id] = nil
            Task { await model.close() }
        }
        for request in tabs where models[request.id] == nil {
            let model = DocumentModel(pdfURL: request.pdfURL, plan: request.plan, startInMarkup: request.startInMarkup, environment: environment)
            // iOS: Markup needs the PDF's folder; open the folder picker there (no question first). The granted PDF reopens in this tab, straight into Markup.
            model.onMarkupNeedsFolder = { [library] in library.requestImport(.folder, reopening: request.pdfURL, startsMarkup: true) }
            model.onFocus = { [library] in library.tabs.focus(request.id) }
            model.setProfileCSS(profileCSS)
            models[request.id] = model
            Task { await model.load() }
        }
    }

    func setProfileCSS(_ css: String) {
        profileCSS = css
        for model in models.values { model.setProfileCSS(css) }
    }

    func didEnterBackground() async {
        for model in models.values { await model.didEnterBackground() }
    }

    func didBecomeActive() async {
        for model in models.values { await model.didBecomeActive() }
    }
}
