import DevStyleKit
import PDFMarkupCore
import SwiftUI
import WebKit

struct DocumentScreen: View {
    let library: LibraryModel
    let environment: AppEnvironment
    let request: LibraryModel.OpenRequest
    @State private var model: DocumentModel?
    @Environment(\.scenePhase) private var scenePhase
    /// The DevStyle profile for this window's appearance (see `PDFStyle`).
    @Environment(\.dsTheme) private var dsTheme

    var body: some View {
        Group {
            if let model {
                content(model)
            } else {
                ProgressView()
            }
        }
        .navigationTitle(request.pdfURL.lastPathComponent)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .task {
            let m = DocumentModel(pdfURL: request.pdfURL, plan: request.plan, startInMarkup: request.startInMarkup, environment: environment)
            // iOS: Markup needs the PDF's folder; open the folder picker there (no question first). The
            // granted PDF reopens straight into Markup.
            m.onMarkupNeedsFolder = { library.requestImport(.folder, reopening: request.pdfURL, startsMarkup: true) }
            m.setProfileCSS(dsTheme.profile.css)
            model = m
            await m.load()
        }
        .onChange(of: dsTheme.profile.css) { _, css in model?.setProfileCSS(css) }
        .onDisappear {
            // D8: flush on document close (bounded by the controller's flush timeout). On macOS a quit
            // while the document is open is covered by AppDelegate, which awaits this same close.
            if let model { Task { await model.close() } }
        }
        .onChange(of: scenePhase) { _, phase in
            guard let model else { return }
            switch phase {
            case .background:
                BackgroundFlush.run { await model.didEnterBackground() }
            case .active:
                Task { await model.didBecomeActive() }
            default:
                break
            }
        }
    }

    @ViewBuilder
    private func content(_ model: DocumentModel) -> some View {
        switch model.phase {
        case .loading:
            VStack(spacing: 12) {
                ProgressView()
                Text("Opening \(model.displayName)…")
                Text("Files stored online-only are downloaded first.").font(.footnote).foregroundStyle(.secondary)
            }
        case let .failed(message):
            ContentUnavailableView("Could not open this PDF", systemImage: "exclamationmark.triangle", description: Text(message))
        case .ready:
            VStack(spacing: 0) {
                if let webView = model.webView {
                    WebViewContainer(webView: webView)
                        .ignoresSafeArea(.container, edges: .bottom)
                }
            }
            .exportPresenter(file: Binding(get: { model.exportedFile }, set: { if $0 == nil { model.finishedSharingExport() } }))
            .focusedSceneValue(\.documentCommands, DocumentCommandTarget(
                printDocument: { model.requestPrint() },
                find: { model.requestFind($0) }
            ))
            .alert("Problem", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(model.alertMessage ?? "")
            }
        }
    }
}
