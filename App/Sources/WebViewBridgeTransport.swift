import Foundation
import PDFMarkupCore
import WebKit

/// BridgeTransport over WKWebView: web → native via a WKScriptMessageHandler, native → web via
/// `callAsyncJavaScript` with the JSON passed as an argument (no string splicing, no PDF bytes).
///
/// Inbound messages must come from the main frame of the app's own origin and carry this load's
/// capability token (`BridgeCapability`); anything else is dropped and logged.
@MainActor
final class WebViewBridgeTransport: NSObject, BridgeTransport, WKScriptMessageHandler {
    weak var webView: WKWebView?
    var onReceive: ((WebToNativeMessage) -> Void)?
    var onSendFailed: ((NativeToWebMessage, String) -> Void)?
    var onDecodeError: ((String) -> Void)?
    /// Per-load secret injected at document start; see `BridgeCapability`.
    let token = BridgeCapability.makeToken()

    func send(_ message: NativeToWebMessage) {
        guard let webView else {
            onSendFailed?(message, "no web view")
            return
        }
        let json: String
        do {
            json = try BridgeCodec.encode(message)
        } catch {
            onSendFailed?(message, "could not encode: \(error.localizedDescription)")
            return
        }
        webView.callAsyncJavaScript("\(BridgeProtocol.receiveFunction)(json)", arguments: ["json": json], in: nil, in: .page) { [weak self] result in
            if case let .failure(error) = result {
                // Release anyone waiting on a reply (e.g. a flush) instead of letting them hang.
                self?.onSendFailed?(message, error.localizedDescription)
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == AppSchemeHandler.scheme else {
            onDecodeError?("dropped bridge message from a frame outside the app")
            return
        }
        guard let body = message.body as? String else {
            onDecodeError?("bridge message body is not a string")
            return
        }
        do {
            onReceive?(try BridgeCapability.open(body, expectedToken: token))
        } catch let rejection as BridgeCapability.Rejection {
            onDecodeError?("rejected bridge message: \(rejection)")
        } catch {
            onDecodeError?("could not decode bridge message: \(error)")
        }
    }
}

/// Breaks the WKUserContentController → handler retain cycle.
@MainActor
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
