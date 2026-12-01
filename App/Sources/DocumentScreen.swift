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
                // The sidecar badge concerns Excalidraw markup only, so it shows only in Markup mode.
                if model.storageMode == .fallback, model.webMode == .markup {
                    FallbackBadge(onExport: { model.shareSidecar() }, onRelink: { library.requestImport(.folder, reopening: request.pdfURL) })
                }
                if let webView = model.webView {
                    WebViewContainer(webView: webView)
                        .ignoresSafeArea(.container, edges: .bottom)
                }
            }
            .exportPresenter(file: Binding(get: { model.exportedFile }, set: { if $0 == nil { model.finishedSharingExport() } }))
            .exportPresenter(file: Binding(get: { model.sidecarToShare }, set: { if $0 == nil { model.finishedSharingSidecar() } }))
            .alert(
                "Allow saving markup next to this PDF?",
                isPresented: Binding(get: { model.markupGrantFolder != nil }, set: { if !$0 { model.markupGrantFolder = nil } }),
                presenting: model.markupGrantFolder
            ) { _ in
                Button("Choose Folder…") {
                    model.markupGrantFolder = nil
                    library.requestImport(.folder, reopening: request.pdfURL, startsMarkup: true)
                }
                Button("Not Now", role: .cancel) {
                    library.declineGrant(for: request.pdfURL)
                    model.continueMarkupWithoutGrant()
                }
            } message: { folder in
                Text("Markup is saved in a sidecar file. “\(request.pdfURL.lastPathComponent)” is outside the folders you have granted. Grant “\(folder.lastPathComponent)” (or a folder above it) so the sidecar is saved next to the PDF and syncs with it. If you choose Not Now, markup is kept on this device only.")
            }
            .alert("Problem", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(model.alertMessage ?? "")
            }
        }
    }
}

/// D1: persistent badge while the sidecar lives in the app container instead of next to the PDF.
struct FallbackBadge: View {
    let onExport: () -> Void
    let onRelink: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Label("Sidecar not syncing", systemImage: "exclamationmark.icloud")
                .font(.callout.weight(.semibold))
            Spacer()
            Button("Export", action: onExport)
            Button("Relink", action: onRelink)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(.yellow.opacity(0.25))
        .accessibilityElement(children: .combine)
    }
}
