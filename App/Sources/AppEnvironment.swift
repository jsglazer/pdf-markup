import Foundation
import os
import PDFMarkupCore

/// Production wiring of the injectable core services. Nothing here hardcodes a user or Dropbox path:
/// the defaults suite is named, and directories come from FileManager.
struct AppEnvironment: Sendable {
    static let defaultsSuiteName = "com.jsglazer.pdf-markup.state"

    let io: FileCoordinating
    let directories: AppDirectories
    let roots: RootFolderStore
    let recents: RecentFilesStore
    let ring: SidecarVersionRing
    /// Originals kept before the first annotation save, and annotations that could not be saved.
    let backups: PDFBackups
    /// Pre-1.0.11 on-device sidecars, moved next to their PDFs on open and otherwise cleaned up.
    let legacySidecars: LegacyContainerSidecars

    static func live() throws -> AppEnvironment {
        guard let defaults = UserDefaults(suiteName: defaultsSuiteName) else {
            throw CocoaError(.featureUnsupported)
        }
        let io = CoordinatedFileIO()
        let directories = try AppDirectories.system()
        let codec = SystemBookmarkCodec()
        return AppEnvironment(
            io: io,
            directories: directories,
            roots: RootFolderStore(defaults: defaults, codec: codec),
            recents: RecentFilesStore(defaults: defaults, codec: codec),
            ring: SidecarVersionRing(directory: directories.sidecarHistory, io: io),
            backups: PDFBackups(directory: backupsDirectory(directories)),
            legacySidecars: LegacyContainerSidecars(directory: directories.sidecars, io: io)
        )
    }
}

extension AppEnvironment {
    /// iOS: in Documents, which the Files app shows (UIFileSharingEnabled). macOS: in the app's container, opened with File ▸ Show PDF Backups.
    static func backupsDirectory(_ directories: AppDirectories) -> URL {
        #if os(iOS)
        let parent = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first ?? directories.applicationSupport
        #else
        let parent = directories.applicationSupport
        #endif
        return parent.appendingPathComponent(PDFBackups.folderName, isDirectory: true)
    }

    /// `tmp/Exports`: flattened PDFs handed to the share sheet / save panel (D9).
    var exportScratch: ScratchFolder {
        ScratchFolder(parent: FileManager.default.temporaryDirectory, name: "Exports")
    }

    /// Pre-1.0.11 scratch folder for on-device sidecar exports; only cleared now.
    private var sidecarExportScratch: ScratchFolder {
        ScratchFolder(parent: FileManager.default.temporaryDirectory, name: "SidecarExport")
    }

    /// Launch-time cleanup, run off the main actor: no share is in progress at launch, so leftover
    /// export copies go, version-ring folders of documents unused for 90 days are pruned, and old on-device
    /// sidecars that hold no markup (or belong to no PDF) are deleted.
    func housekeeping() async {
        let env = self
        await Task.detached(priority: .utility) {
            env.exportScratch.clear()
            env.sidecarExportScratch.clear()
            do {
                let removed = try env.legacySidecars.purgeUnneeded()
                if removed > 0 { AppLog.storage.info("removed \(removed) unneeded on-device sidecar file(s)") }
            } catch {
                AppLog.storage.error("on-device sidecar cleanup failed: \(error.localizedDescription, privacy: .public)")
            }
            do {
                let removed = try env.backups.prune()
                if !removed.isEmpty { AppLog.storage.info("pruned \(removed.count) old PDF backup(s)") }
            } catch {
                AppLog.storage.error("PDF backup pruning failed: \(error.localizedDescription, privacy: .public)")
            }
            do {
                let removed = try env.ring.pruneDocuments(unusedFor: SidecarVersionRing.defaultRetention)
                if !removed.isEmpty { AppLog.storage.info("pruned \(removed.count) unused sidecar history folder(s)") }
            } catch {
                AppLog.storage.error("sidecar history pruning failed: \(error.localizedDescription, privacy: .public)")
            }
        }.value
    }
}
