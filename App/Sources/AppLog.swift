import os

/// Unified logging (visible in Console.app and `log stream`, on device and in release builds), in place
/// of `print`, which release builds and devices do not surface.
enum AppLog {
    static let subsystem = "com.jsglazer.pdf-markup"
    static let bridge = Logger(subsystem: subsystem, category: "bridge")
    static let web = Logger(subsystem: subsystem, category: "web")
    static let document = Logger(subsystem: subsystem, category: "document")
    static let storage = Logger(subsystem: subsystem, category: "storage")
}
