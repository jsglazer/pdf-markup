import Foundation

/// What a `pdfmarkup://app/<path>` request maps to. Pure, so the scheme handler's path containment is
/// testable without WebKit.
public enum WebBundleRoute: Equatable, Sendable {
    public static let documentPrefix = "/__document__/"

    /// A registered PDF, by its unguessable token.
    case document(token: String)
    /// A file inside the bundled web folder.
    case file(URL)
    /// Anything else, including every path that would escape the web folder.
    case notFound

    /// - Parameters:
    ///   - urlPath: `URL.path` of the request (already percent-decoded).
    ///   - webRoot: the bundled `web` folder.
    public static func resolve(urlPath path: String, webRoot: URL) -> WebBundleRoute {
        if path.hasPrefix(documentPrefix) {
            let name = path.dropFirst(documentPrefix.count)
            guard name.hasSuffix(".pdf") else { return .notFound }
            let token = String(name.dropLast(".pdf".count))
            // Tokens are lowercased UUIDs; anything else is not one of ours.
            guard !token.isEmpty, token.allSatisfy({ $0.isHexDigit || $0 == "-" }) else { return .notFound }
            return .document(token: token)
        }
        let root = webRoot.standardizedFileURL
        let relative = path == "/" || path.isEmpty ? "index.html" : String(path.drop(while: { $0 == "/" }))
        let fileURL = root.appendingPathComponent(relative).standardizedFileURL
        // Refuse anything that escapes the bundled web folder.
        guard fileURL.path.hasPrefix(root.path + "/") else { return .notFound }
        return .file(fileURL)
    }
}

/// Defense in depth for the bridge. The whole web core is one bundle in the page world, so a dedicated
/// `WKContentWorld` would isolate nothing (the app's own code must reach the handler). Instead the native
/// side injects a per-load random token at document start; `web/src/bridge/capability.ts` captures and
/// deletes it — together with `postMessage` and `JSON.stringify` — before any other module runs, and
/// every web → native message must carry it. Script that runs later (a bundled dependency, or code
/// reached through a PDF.js bug) cannot read the token, so it cannot forge `saveScene`/`exportReady`.
public enum BridgeCapability {
    /// JSON key the web core adds to every message it posts.
    public static let tokenKey = "bridgeToken"
    /// Window property the injected script defines and the web core deletes on boot.
    public static let windowProperty = "__pdfMarkupBridgeToken"

    public enum Rejection: Error, Equatable {
        case missingToken
        case wrongToken
    }

    /// 32 random bytes, lowercase hex.
    public static func makeToken() -> String {
        var generator = SystemRandomNumberGenerator()
        return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max, using: &generator)) }.joined()
    }

    /// The document-start user script. Only hex digits of the token are kept, so nothing else can be
    /// spliced into the script.
    public static func injectionScript(token: String) -> String {
        let safe = token.filter(\.isHexDigit)
        return #"Object.defineProperty(window, "\#(windowProperty)", { value: "\#(safe)", configurable: true, enumerable: false, writable: false });"#
    }

    private struct Envelope: Decodable {
        let bridgeToken: String?
    }

    /// Checks the token, then decodes the message. A message without the right token is rejected.
    public static func open(_ body: String, expectedToken: String) throws -> WebToNativeMessage {
        let envelope = try JSONDecoder().decode(Envelope.self, from: Data(body.utf8))
        guard let token = envelope.bridgeToken else { throw Rejection.missingToken }
        guard !expectedToken.isEmpty, constantTimeEqual(token, expectedToken) else { throw Rejection.wrongToken }
        return try BridgeCodec.decodeWebMessage(body)
    }

    static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let lhs = Array(a.utf8), rhs = Array(b.utf8)
        guard lhs.count == rhs.count else { return false }
        var diff: UInt8 = 0
        for index in lhs.indices { diff |= lhs[index] ^ rhs[index] }
        return diff == 0
    }
}

/// Bounds how often a crashed WebContent process is reloaded, so a page that dies on every load (e.g. a
/// PDF that always exhausts memory) ends in an error instead of a reload loop.
public struct ReloadBudget: Sendable {
    public let limit: Int
    public let window: TimeInterval
    private var recent: [Date] = []

    public init(limit: Int = 3, window: TimeInterval = 60) {
        self.limit = max(1, limit)
        self.window = window
    }

    /// Records a termination at `now`; true while fewer than `limit` happened within `window`.
    public mutating func shouldReload(at now: Date = Date()) -> Bool {
        recent = recent.filter { now.timeIntervalSince($0) < window } + [now]
        return recent.count <= limit
    }
}

/// Open documents that must flush before the process exits (macOS quit). Each registered close is
/// bounded by the bridge controller's flush timeout, so `closeAll()` always finishes.
@MainActor
public final class CloseRegistry {
    private var entries: [(owner: ObjectIdentifier, close: @MainActor () async -> Void)] = []

    public init() {}

    public var isEmpty: Bool { entries.isEmpty }
    public var count: Int { entries.count }

    public func register(_ owner: AnyObject, close: @escaping @MainActor () async -> Void) {
        let id = ObjectIdentifier(owner)
        entries.removeAll { $0.owner == id }
        entries.append((id, close))
    }

    public func unregister(_ owner: AnyObject) {
        let id = ObjectIdentifier(owner)
        entries.removeAll { $0.owner == id }
    }

    /// Closes every registered document, waiting for each.
    public func closeAll() async {
        let pending = entries
        entries.removeAll()
        for entry in pending { await entry.close() }
    }
}
