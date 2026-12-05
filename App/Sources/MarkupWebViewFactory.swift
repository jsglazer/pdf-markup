import DevStyleKit
import Foundation
import PDFMarkupCore
import WebKit
#if os(iOS)
import UIKit
#endif

/// Builds the single WKWebView that hosts the web core, with:
/// - the pdfmarkup:// scheme handler (bundle + PDF bytes),
/// - a content rule list that blocks every http(s) load (offline guarantee on top of the CSP),
/// - a navigation policy that only allows pdfmarkup:// navigations,
/// - native zoom disabled (D3) and Scribble disabled on the drawing surface (D4),
/// - the bridge capability token injected at document start, before any page script runs.
@MainActor
enum MarkupWebViewFactory {
    static let blockNetworkRules = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#

    /// - Parameter profileCSS: the active DevStyle profile, in place before the page first renders
    ///   (later changes go through `DSWebInjector.apply`).
    /// - Parameter onFocus: the user clicked or tapped into the page (Update007: which pane has focus).
    static func make(
        schemeHandler: AppSchemeHandler, transport: WebViewBridgeTransport, navigationDelegate: WKNavigationDelegate,
        profileCSS: String = "", onFocus: (@MainActor () -> Void)? = nil
    ) -> WKWebView {
        let config = WKWebViewConfiguration()
        if !profileCSS.isEmpty {
            config.userContentController.addUserScript(DSWebInjector.userScript(css: profileCSS))
        }
        // The app version for the web core's status bar (Update007), from the bundle that is running.
        config.userContentController.addUserScript(WKUserScript(
            source: versionScript(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.setURLSchemeHandler(schemeHandler, forURLScheme: AppSchemeHandler.scheme)
        config.userContentController.add(WeakScriptMessageHandler(transport), name: BridgeProtocol.handlerName)
        config.userContentController.addUserScript(WKUserScript(
            source: BridgeCapability.injectionScript(token: transport.token),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.websiteDataStore = .nonPersistent()
        #if os(iOS)
        config.allowsInlineMediaPlayback = false
        config.dataDetectorTypes = []
        #endif

        let webView = FocusReportingWebView(frame: .zero, configuration: config)
        webView.onFocus = onFocus
        webView.navigationDelegate = navigationDelegate
        transport.webView = webView
        #if DEBUG
        webView.isInspectable = true
        #endif

        #if os(iOS)
        // D3: the TypeScript ZoomController owns zoom; WebKit's own pinch-zoom is off.
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.minimumZoomScale = 1
        webView.scrollView.maximumZoomScale = 1
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // D4: no iPadOS Scribble (handwriting-to-text) on the drawing surface.
        webView.addInteraction(UIScribbleInteraction(delegate: ScribbleBlocker.shared))
        #else
        webView.allowsMagnification = false
        #endif
        return webView
    }

    /// Versioned: a change to `blockNetworkRules` must come with a new identifier, so a list compiled by an earlier version is never reused.
    static let ruleListIdentifier = "pdfmarkup-block-network-1"

    /// Installs the network-blocking rule list, then loads the app page. The compiled list is kept by WebKit across launches and by this process, so only the first document ever opened pays for compiling it.
    static func load(_ webView: WKWebView) async {
        if let rules = await blockNetworkRuleList() {
            webView.configuration.userContentController.add(rules)
        }
        webView.load(URLRequest(url: AppSchemeHandler.indexURL))
    }

    private static var cachedRules: WKContentRuleList?

    private static func blockNetworkRuleList() async -> WKContentRuleList? {
        if let cachedRules { return cachedRules }
        guard let store = WKContentRuleListStore.default() else { return nil }
        var rules = try? await store.contentRuleList(forIdentifier: ruleListIdentifier)
        if rules == nil {
            rules = try? await store.compileContentRuleList(forIdentifier: ruleListIdentifier, encodedContentRuleList: blockNetworkRules)
        }
        cachedRules = rules
        return rules
    }

    /// `window.__PDFMARKUP_VERSION__`, read once by the web core for its status bar.
    static func versionScript(_ version: String) -> String {
        let digitsAndDots = version.filter { $0.isNumber || $0 == "." }
        return "window.__PDFMARKUP_VERSION__ = \"\(digitsAndDots)\";"
    }
}

/// Reports when the user clicks or taps into the page, so the app knows which document has focus when two are side by side (Update007). macOS: the web view becomes first responder on a click. iOS: a tap recognizer that never cancels or delays the page's own touches (WebKit's content view, not the web view, is first responder there).
@MainActor
final class FocusReportingWebView: WKWebView {
    var onFocus: (@MainActor () -> Void)?

    #if os(macOS)
    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became { onFocus?() }
        return became
    }
    #else
    private lazy var focusTap: UITapGestureRecognizer = {
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesBegan = false
        tap.delaysTouchesEnded = false
        tap.delegate = FocusTapDelegate.shared
        return tap
    }()

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        addGestureRecognizer(focusTap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    @objc private func tapped() { onFocus?() }
    #endif
}

#if os(iOS)
/// Lets the focus tap run alongside WebKit's own gesture recognizers.
@MainActor
private final class FocusTapDelegate: NSObject, UIGestureRecognizerDelegate {
    static let shared = FocusTapDelegate()

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
#endif

/// Only pdfmarkup:// (and about:blank) may load in the web view. Also reports a WebContent process
/// crash (memory pressure on iPad with large PDFs, or a crash) so the document can recover.
@MainActor
final class LocalOnlyNavigationDelegate: NSObject, WKNavigationDelegate {
    var onWebContentTerminated: (() -> Void)?

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        let scheme = navigationAction.request.url?.scheme
        return scheme == AppSchemeHandler.scheme || navigationAction.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        onWebContentTerminated?()
    }
}

#if os(iOS)
@MainActor
final class ScribbleBlocker: NSObject, UIScribbleInteractionDelegate {
    static let shared = ScribbleBlocker()

    func scribbleInteraction(_ interaction: UIScribbleInteraction, shouldBeginAt location: CGPoint) -> Bool {
        false
    }
}
#endif
