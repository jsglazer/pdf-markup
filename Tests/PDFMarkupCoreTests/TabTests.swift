import Foundation
import Testing
@testable import PDFMarkupCore

/// Update007: document tabs, side by side, ⌘W, and the sidecar read started before the page is ready.
@Suite("Update007: document tabs")
struct DocumentTabsTests {
    func request(_ name: String) -> LibraryModel.OpenRequest {
        LibraryModel.OpenRequest(pdfURL: URL(fileURLWithPath: "/tmp/tabs/\(name).pdf"), plan: .relatedItem)
    }

    @Test func openingAddsATabAfterTheFocusedOneAndShowsIt() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.show(a.id)
        tabs.open(c)
        #expect(tabs.tabs.map(\.id) == [a.id, c.id, b.id])
        #expect(tabs.focusedID == c.id)
        #expect(tabs.mainID == c.id)
        #expect(!tabs.isSideBySide)
    }

    @Test func draggingATabMovesItToTheTargetsPosition() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.show(b.id)
        tabs.move(a.id, to: c.id) // rightward: lands after the target
        #expect(tabs.tabs.map(\.id) == [b.id, c.id, a.id])
        tabs.move(a.id, to: b.id) // leftward: lands before the target
        #expect(tabs.tabs.map(\.id) == [a.id, b.id, c.id])
        tabs.move(a.id, to: a.id)
        tabs.move(UUID(), to: a.id)
        #expect(tabs.tabs.map(\.id) == [a.id, b.id, c.id])
        #expect(tabs.focusedID == b.id) // focus and panes do not change
        #expect(tabs.mainID == b.id)
    }

    @Test func aPDFAlreadyOpenIsShownNotOpenedTwice() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b")
        tabs.open(a)
        tabs.open(b)
        tabs.open(request("a"))
        #expect(tabs.tabs.count == 2)
        #expect(tabs.focusedID == a.id)
    }

    @Test func reopeningInPlaceKeepsThePositionAndPane() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b")
        tabs.open(a)
        tabs.open(b)
        let fresh = request("a")
        tabs.open(fresh, replacing: true)
        #expect(tabs.tabs.map(\.id) == [fresh.id, b.id])
        #expect(tabs.mainID == b.id) // a was not on screen; it stays off screen
        tabs.show(fresh.id)
        let again = request("a")
        tabs.open(again, replacing: true)
        #expect(tabs.mainID == again.id)
    }

    @Test func closingTheFocusedTabShowsTheOneUsedBefore() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.show(a.id)
        #expect(tabs.closeFocused()?.id == a.id)
        #expect(tabs.focusedID == c.id) // most recently used, not the neighbour
        tabs.closeFocused()
        tabs.closeFocused()
        #expect(tabs.isEmpty)
        #expect(tabs.focusedID == nil)
        #expect(tabs.closeFocused() == nil)
    }

    @Test func sideBySidePutsTheFocusedTabLeftAndThePickedTabRight() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.showSideBySide(with: a.id)
        #expect(tabs.mainID == c.id)
        #expect(tabs.sideID == a.id)
        #expect(tabs.focusedPane == .main)
        #expect(tabs.sideBySideCandidates.map(\.id) == [a.id, b.id])
        tabs.showSideBySide(with: c.id) // itself: ignored
        #expect(tabs.sideID == a.id)
    }

    @Test func choosingATabShowsItInTheFocusedPaneAndNeverInBoth() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.showSideBySide(with: a.id) // c | a
        tabs.focus(a.id)
        #expect(tabs.focusedPane == .side)
        tabs.show(b.id) // replaces the focused (side) pane
        #expect(tabs.mainID == c.id)
        #expect(tabs.sideID == b.id)
        tabs.show(c.id) // already on screen: focus moves, nothing is replaced
        #expect(tabs.focusedPane == .main)
        #expect(tabs.sideID == b.id)
    }

    @Test func closingAPaneInSideBySide() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b")
        tabs.open(a)
        tabs.open(b)
        tabs.showSideBySide(with: a.id) // b | a
        tabs.focus(a.id)
        tabs.closeFocused() // the side pane's tab: back to one pane
        #expect(tabs.mainID == b.id)
        #expect(!tabs.isSideBySide)

        let c = request("c")
        tabs.open(c)
        tabs.showSideBySide(with: b.id) // c | b
        tabs.closeFocused() // the main pane's tab, with no other tab left: b takes the window
        #expect(tabs.mainID == b.id)
        #expect(tabs.sideID == nil)
    }

    @Test func closingTheMainPaneKeepsSideBySideWhenAnotherTabIsLeft() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.showSideBySide(with: b.id) // c | b
        tabs.closeFocused()
        #expect(tabs.mainID == a.id)
        #expect(tabs.sideID == b.id)
    }

    @Test func toggleSideBySidePairsWithThePreviousTabAndBack() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.show(a.id)
        tabs.toggleSideBySide()
        #expect(tabs.mainID == a.id)
        #expect(tabs.sideID == c.id)
        tabs.focus(c.id)
        tabs.toggleSideBySide()
        #expect(tabs.mainID == c.id) // the focused tab stays
        #expect(!tabs.isSideBySide)
    }

    @Test func nextAndPreviousTabSkipTheOtherPane() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.show(a.id)
        tabs.showAdjacent(1)
        #expect(tabs.focusedID == b.id)
        tabs.showAdjacent(-1)
        tabs.showAdjacent(-1) // wraps
        #expect(tabs.focusedID == c.id)
        tabs.showSideBySide(with: a.id) // c | a
        tabs.showAdjacent(1) // a is in the other pane: skipped
        #expect(tabs.mainID == b.id)
        #expect(tabs.sideID == a.id)
    }

    @Test func closeOthers() {
        var tabs = DocumentTabs()
        let a = request("a"), b = request("b"), c = request("c")
        tabs.open(a)
        tabs.open(b)
        tabs.open(c)
        tabs.showSideBySide(with: a.id)
        tabs.closeOthers(than: b.id)
        #expect(tabs.tabs.map(\.id) == [b.id])
        #expect(tabs.mainID == b.id)
        #expect(!tabs.isSideBySide)
    }
}

@MainActor
@Suite("Update007: sidecar read before the page is ready")
struct PrefetchOpenTests {
    @Test func theFirstReadyUsesTheSidecarReadAlreadyUnderWay() async throws {
        let fixture = try ControllerFixture()
        try Data("{\"saved\":1}".utf8).write(to: SiblingSidecarStore.sidecarURL(forPDF: fixture.pdf))
        fixture.controller.prefetchOpen()
        await fixture.controller.drainIO()
        // Changed after the prefetch: the first ready still sends what was read (the page is not open yet).
        try Data("{\"saved\":2}".utf8).write(to: SiblingSidecarStore.sidecarURL(forPDF: fixture.pdf))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 1)
        #expect(sentSidecar(fixture) == "{\"saved\":1}")
        // A later ready (the page reloaded after its process died) reads the file again.
        fixture.controller.webContentDidTerminate()
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 2)
        #expect(sentSidecar(fixture) == "{\"saved\":2}")
    }

    @Test func withoutAPrefetchReadyReadsTheSidecar() async throws {
        let fixture = try ControllerFixture()
        try Data("{\"saved\":3}".utf8).write(to: SiblingSidecarStore.sidecarURL(forPDF: fixture.pdf))
        fixture.transport.receiveFromWeb(.ready(protocolVersion: BridgeProtocol.version))
        await fixture.controller.drainIO()
        #expect(sentSidecar(fixture) == "{\"saved\":3}")
    }

    @Test func aPrefetchAfterReadyOrCloseDoesNothing() async throws {
        let fixture = try ControllerFixture(flushTimeout: .milliseconds(20))
        await fixture.controller.close()
        fixture.controller.prefetchOpen()
        await fixture.controller.drainIO()
        #expect(fixture.openDocumentCount() == 0)
    }

    private func sentSidecar(_ fixture: ControllerFixture) -> String? {
        for message in fixture.transport.sent.reversed() {
            if case let .openDocument(_, _, _, sidecarJSON, _, _) = message { return sidecarJSON }
        }
        return nil
    }
}
