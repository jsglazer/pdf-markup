import Foundation
import Testing

/// Static checks that make the reviewer criteria machine-checkable: they scan the Swift sources of
/// the core package and the app shell.
@Suite("Reviewer criteria (source scan)")
struct ReviewerCriteriaTests {
    static let repoRoot: URL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    static func swiftSources() -> [(URL, String)] {
        let dirs = ["Sources", "Tests", "App/Sources"].map { repoRoot.appendingPathComponent($0) }
        var out: [(URL, String)] = []
        for dir in dirs {
            guard let e = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil) else { continue }
            for case let url as URL in e where url.pathExtension == "swift" {
                if let text = try? String(contentsOf: url, encoding: .utf8) { out.append((url, text)) }
            }
        }
        return out
    }

    @Test func noStandardUserDefaultsOrHardcodedUserPaths() {
        let sources = Self.swiftSources()
        #expect(sources.count > 10)
        let standard = "UserDefaults" + ".standard"
        let banned = [standard, "\"/Users/", "\"~/", "/Dropbox/", "CloudStorage/Dropbox"]
        for (url, text) in sources where url.lastPathComponent != "ReviewerCriteriaTests.swift" {
            for needle in banned {
                #expect(!text.contains(needle), "\(url.lastPathComponent) contains \(needle)")
            }
        }
    }

    @Test func everySecurityScopeStartIsBalancedByADeferredStop() {
        for (url, text) in Self.swiftSources() where url.lastPathComponent != "ReviewerCriteriaTests.swift" {
            let lines = text.components(separatedBy: "\n")
            for (i, line) in lines.enumerated() where line.contains("startAccessingSecurityScopedResource()") {
                let next = lines.dropFirst(i + 1).prefix(1).joined()
                #expect(next.contains("defer") && next.contains("stopAccessingSecurityScopedResource()"),
                        "\(url.lastPathComponent):\(i + 1) start without an immediately deferred stop")
            }
        }
    }

    @Test func pdfBytesNeverGoThroughEvaluateJavaScript() {
        for (url, text) in Self.swiftSources() where url.lastPathComponent != "ReviewerCriteriaTests.swift" {
            #expect(!text.contains("evaluateJavaScript"), "\(url.lastPathComponent) uses evaluateJavaScript")
            if text.contains("callAsyncJavaScript") {
                #expect(!text.contains("base64EncodedString"), "\(url.lastPathComponent) base64-encodes data near JS calls")
            }
        }
    }

    @Test func sidecarStoresUseTheFileCoordinator() throws {
        let storage = try String(contentsOf: Self.repoRoot.appendingPathComponent("Sources/PDFMarkupCore/SidecarStorage.swift"), encoding: .utf8)
        #expect(!storage.contains("Data(contentsOf"))
        #expect(!storage.contains(".write(to"))
        let io = try String(contentsOf: Self.repoRoot.appendingPathComponent("Sources/PDFMarkupCore/FileCoordination.swift"), encoding: .utf8)
        let coordinated = io.components(separatedBy: "NSFileCoordinator(filePresenter: nil).coordinate(").count - 1
            + io.components(separatedBy: "NSFileCoordinator(filePresenter: presenter).coordinate(").count - 1
        #expect(coordinated == 5) // read, write (both optionally as a related item), checked update, delete, list
    }

    // MARK: Audit 20261111 — App-target fixes that only a source scan can pin (no App test target).

    static func appSource(_ name: String) throws -> String {
        try String(contentsOf: repoRoot.appendingPathComponent("App/Sources/\(name)"), encoding: .utf8)
    }

    @Test func diagnosticsUseUnifiedLoggingNotPrint() {
        for (url, text) in Self.swiftSources() where !url.path.contains("/Tests/") {
            #expect(!text.contains("print("), "\(url.lastPathComponent) uses print instead of os.Logger")
        }
    }

    @Test func webContentTerminationIsHandled() throws {
        let factory = try Self.appSource("MarkupWebViewFactory.swift")
        #expect(factory.contains("func webViewWebContentProcessDidTerminate(_ webView: WKWebView)"))
        let model = try Self.appSource("DocumentModel.swift")
        #expect(model.contains("onWebContentTerminated"))
        #expect(model.contains("webContentDidTerminate()"))
    }

    @Test func aFailedJavaScriptSendReleasesWaiters() throws {
        let transport = try Self.appSource("WebViewBridgeTransport.swift")
        #expect(transport.contains("case let .failure(error) = result"))
        #expect(transport.components(separatedBy: "onSendFailed?(").count - 1 >= 3) // no web view, encode, JS failure
        #expect(transport.contains("BridgeCapability.open(body, expectedToken: token)"))
    }

    @Test func theCapabilityTokenIsInjectedAtDocumentStart() throws {
        let factory = try Self.appSource("MarkupWebViewFactory.swift")
        #expect(factory.contains("BridgeCapability.injectionScript(token: transport.token)"))
        #expect(factory.contains("injectionTime: .atDocumentStart"))
        let boot = try String(contentsOf: Self.repoRoot.appendingPathComponent("web/src/boot.ts"), encoding: .utf8)
        let capture = try #require(boot.range(of: "captureBridgeCapabilities(window"))
        let mainImport = try #require(boot.range(of: "import(\"./main\")"))
        #expect(capture.lowerBound < mainImport.lowerBound)
    }

    @Test func pdfHashingAndSidecarAccessStayOffTheMainActor() throws {
        let model = try Self.appSource("DocumentModel.swift")
        #expect(!model.contains("PDFFingerprint"), "hash inside PDFLoader's detached task")
        #expect(!model.contains("coordinatedRead"), "sidecar access must go through the session queue")
    }

    @Test func exportNamesAreSanitizedAndScratchFilesCleaned() throws {
        let model = try Self.appSource("DocumentModel.swift")
        #expect(model.contains("ExportFileName.sanitized(fileName)"))
        #expect(!model.contains("appendingPathComponent(fileName)"))
        #expect(model.contains("exportScratch.remove("))
        let env = try Self.appSource("AppEnvironment.swift")
        #expect(env.contains("pruneDocuments(unusedFor:"))
    }

    @Test func schemeHandlerUsesTheTestedRouteResolver() throws {
        let handler = try Self.appSource("AppSchemeHandler.swift")
        #expect(handler.contains("WebBundleRoute.resolve(urlPath: url.path, webRoot: webRoot)"))
    }

    @Test func macOSQuitAwaitsTheCloseFlush() throws {
        let app = try Self.appSource("PDFMarkupApp.swift")
        #expect(app.contains("@NSApplicationDelegateAdaptor(AppDelegate.self)"))
        #expect(app.contains("applicationShouldTerminate"))
        #expect(app.contains(".terminateLater"))
        #expect(app.contains("reply(toApplicationShouldTerminate: true)"))
        let model = try Self.appSource("DocumentModel.swift")
        #expect(model.contains("openDocuments.register(self)"))
        #expect(model.contains("openDocuments.unregister(self)"))
    }
}
