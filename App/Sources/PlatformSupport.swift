import SwiftUI
import WebKit
import PDFMarkupCore
#if os(iOS)
import UIKit
#else
import AppKit
import PDFKit
#endif

#if os(iOS)
struct WebViewContainer: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Keeps the app alive long enough to finish the D8 background flush.
@MainActor
enum BackgroundFlush {
    /// Holds the task identifier so the expiration handler and the completion end the same task once.
    @MainActor
    private final class Token {
        var id = UIBackgroundTaskIdentifier.invalid

        func end() {
            guard id != .invalid else { return }
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
    }

    static func run(_ work: @escaping @MainActor () async -> Void) {
        let token = Token()
        token.id = UIApplication.shared.beginBackgroundTask(withName: "Flush markup") {
            MainActor.assumeIsolated { token.end() }
        }
        Task { @MainActor in
            await work()
            token.end()
        }
    }
}

/// Share sheet for the flattened export (D9).
private struct ShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

extension View {
    func exportPresenter(file: Binding<URL?>) -> some View {
        sheet(item: Binding(get: { file.wrappedValue.map(IdentifiedURL.init) }, set: { file.wrappedValue = $0?.url })) { item in
            ShareSheet(url: item.url)
        }
    }
}
#else
struct WebViewContainer: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}

@MainActor
enum BackgroundFlush {
    static func run(_ work: @escaping @MainActor () async -> Void) {
        Task { @MainActor in await work() }
    }
}

/// NSSavePanel for the flattened export (D9).
private struct SavePanelPresenter: ViewModifier {
    @Binding var file: URL?

    func body(content: Content) -> some View {
        content.onChange(of: file) { _, url in
            guard let url else { return }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = url.lastPathComponent
            panel.canCreateDirectories = true
            if panel.runModal() == .OK, let destination = panel.url {
                do {
                    if FileManager.default.fileExists(atPath: destination.path) {
                        _ = try FileManager.default.replaceItemAt(destination, withItemAt: url)
                    } else {
                        try FileManager.default.copyItem(at: url, to: destination)
                    }
                } catch {
                    NSAlert(error: error).runModal()
                }
            }
            file = nil
        }
    }
}

extension View {
    func exportPresenter(file: Binding<URL?>) -> some View {
        modifier(SavePanelPresenter(file: file))
    }
}
#endif

struct IdentifiedURL: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

/// Print (Update005): hands a flattened PDF to the system print dialog. The completion runs on main with
/// nil when the dialog closed (printed or cancelled) or a message when printing could not start.
@MainActor
enum DocumentPrinter {
    #if os(iOS)
    static func present(_ pdf: Data, jobName: String, from view: UIView?, completion: @escaping @MainActor (String?) -> Void) {
        guard UIPrintInteractionController.canPrint(pdf) else {
            completion("this PDF cannot be printed")
            return
        }
        let printer = UIPrintInteractionController.shared
        let info = UIPrintInfo.printInfo()
        info.jobName = jobName
        info.outputType = .general
        printer.printInfo = info
        printer.printingItem = pdf
        let done: UIPrintInteractionController.CompletionHandler = { _, _, error in
            MainActor.assumeIsolated { completion(error?.localizedDescription) }
        }
        // iPad: anchor the print options popover to the top-right of the document (where the toolbar's
        // Print button is); iPhone presents it as a sheet.
        if let view, UIDevice.current.userInterfaceIdiom == .pad {
            let anchor = CGRect(x: view.bounds.maxX - 60, y: view.bounds.minY, width: 44, height: 44)
            printer.present(from: anchor, in: view, animated: true, completionHandler: done)
        } else {
            printer.present(animated: true, completionHandler: done)
        }
    }
    #else
    static func present(_ pdf: Data, jobName: String, from view: NSView?, completion: @escaping @MainActor (String?) -> Void) {
        guard let document = PDFDocument(data: pdf) else {
            completion("the PDF could not be read for printing")
            return
        }
        let info = NSPrintInfo.shared.copy() as? NSPrintInfo ?? NSPrintInfo()
        info.jobDisposition = .spool
        let operation = PDFPrintView.operation(for: document, info: info)
        operation.jobTitle = jobName
        operation.showsPrintPanel = true
        operation.showsProgressPanel = true
        operation.printPanel.options.formUnion([.showsPaperSize, .showsOrientation, .showsScaling, .showsPreview, .showsCopies, .showsPageRange])
        if let window = view?.window {
            let delegate = PrintSheetDelegate(completion: completion)
            operation.runModal(for: window, delegate: delegate, didRun: #selector(PrintSheetDelegate.printOperationDidRun(_:success:contextInfo:)), contextInfo: nil)
        } else {
            operation.run()
            completion(nil)
        }
    }
    #endif
}

#if os(macOS)
/// Receives the end of the print sheet and keeps itself alive until then.
@MainActor
private final class PrintSheetDelegate: NSObject {
    private static var active: Set<PrintSheetDelegate> = []
    private let completion: @MainActor (String?) -> Void

    init(completion: @escaping @MainActor (String?) -> Void) {
        self.completion = completion
        super.init()
        Self.active.insert(self)
    }

    @objc func printOperationDidRun(_ operation: NSPrintOperation, success: Bool, contextInfo: UnsafeMutableRawPointer?) {
        Self.active.remove(self)
        completion(nil)
    }
}

#endif

/// File ▸ Print… and Edit ▸ Find reach the document showing in the key window through this focused value.
struct DocumentCommandTarget {
    let printDocument: @MainActor () -> Void
    /// Find (Update006): open the web core's find bar, or step to the next / previous match.
    let find: @MainActor (FindAction) -> Void
}

struct DocumentCommandTargetKey: FocusedValueKey {
    typealias Value = DocumentCommandTarget
}

extension FocusedValues {
    var documentCommands: DocumentCommandTarget? {
        get { self[DocumentCommandTargetKey.self] }
        set { self[DocumentCommandTargetKey.self] = newValue }
    }
}

/// File ▸ Print… (⌘P), replacing the system's item, and Edit ▸ Find (⌘F, ⌘G, ⇧⌘G, Update006), replacing
/// the system's text-editing group (its Find items search a text field, not the PDF): both act on the
/// document in the key window. On iPad they also show in the ⌘-hold shortcut list.
///
/// The keys reach the page first while the web view has focus (the web core handles ⌘P / ⌘F / ⌘G itself);
/// these menu items cover the rest, such as focus on the window's toolbar. The web core ignores a menu
/// request that repeats a key it has just handled.
struct DocumentCommands: Commands {
    @FocusedValue(\.documentCommands) private var target

    var body: some Commands {
        CommandGroup(replacing: .printItem) {
            Button("Print…") { target?.printDocument() }
                .keyboardShortcut("p", modifiers: .command)
                .disabled(target == nil)
        }
        #if os(macOS)
        CommandGroup(after: .printItem) {
            Button("Show PDF Backups") { PDFBackupsFolder.show() }
        }
        #endif
        CommandGroup(replacing: .textEditing) {
            Button("Find…") { target?.find(.open) }
                .keyboardShortcut("f", modifiers: .command)
                .disabled(target == nil)
            Button("Find Next") { target?.find(.next) }
                .keyboardShortcut("g", modifiers: .command)
                .disabled(target == nil)
            Button("Find Previous") { target?.find(.previous) }
                .keyboardShortcut("g", modifiers: [.command, .shift])
                .disabled(target == nil)
        }
    }
}

#if os(macOS)
/// File ▸ Show PDF Backups: the folder with the originals kept before annotating.
@MainActor
enum PDFBackupsFolder {
    static func show() {
        guard let directories = try? AppDirectories.system() else { return }
        let folder = AppEnvironment.backupsDirectory(directories)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        NSWorkspace.shared.open(folder)
    }
}
#endif

/// A document closed while its last annotations could not be written into the PDF: says where the copy is.
@MainActor
enum UnsavedCopyAlert {
    static func show(_ copy: URL, of name: String) async {
        let title = "Your last annotations were not saved into “\(name)”"
        #if os(macOS)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = "A copy of the PDF with all your annotations was kept instead."
        alert.addButton(withTitle: "Show Copy in Finder")
        alert.addButton(withTitle: "OK")
        if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.activateFileViewerSelecting([copy]) }
        #else
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController
        while let next = top?.presentedViewController { top = next }
        let alert = UIAlertController(
            title: title,
            message: "A copy with all your annotations is in the Files app, under PDF Markup ▸ \(PDFBackups.folderName).",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        top?.present(alert, animated: true)
        #endif
    }
}
