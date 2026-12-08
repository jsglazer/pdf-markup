#if os(macOS)
import AppKit
import PDFKit
import PDFMarkupCore

/// Prints a PDF one page per sheet, placed by `PrintLayout` (Update010). PDFKit's own `printOperation` keeps the print info's default 90 pt / 72 pt text margins and places the scaled page off centre, which left about 50 pt of extra space at the top of every sheet.
@MainActor
final class PDFPrintView: NSView {
    private let document: PDFDocument
    private var paper = CGSize(width: 612, height: 792)
    private var printable = CGRect(x: 0, y: 0, width: 612, height: 792)
    /// The print dialog's Scale setting. AppKit leaves it to a view that does its own pagination; it applies about the paper's centre.
    private var userScale: CGFloat = 1

    static func operation(for document: PDFDocument, info: NSPrintInfo) -> NSPrintOperation {
        // Choosing the printer again loads its real printable area; the shared print info starts with a generic one.
        let paperSize = info.paperSize
        info.printer = NSPrinter(name: info.printer.name) ?? info.printer
        info.paperSize = paperSize
        info.topMargin = 0
        info.bottomMargin = 0
        info.leftMargin = 0
        info.rightMargin = 0
        info.isHorizontallyCentered = true
        info.isVerticallyCentered = true
        info.horizontalPagination = .clip
        info.verticalPagination = .clip
        let operation = NSPrintOperation(view: PDFPrintView(document: document, info: info), printInfo: info)
        operation.canSpawnSeparateThread = false
        return operation
    }

    private init(document: PDFDocument, info: NSPrintInfo) {
        self.document = document
        super.init(frame: .zero)
        adopt(info)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// One paper-sized strip per page, stacked upwards.
    private func adopt(_ info: NSPrintInfo) {
        paper = info.paperSize
        printable = info.imageablePageBounds
        userScale = info.scalingFactor > 0 ? info.scalingFactor : 1
        setFrameSize(CGSize(width: paper.width, height: paper.height * CGFloat(max(1, document.pageCount))))
    }

    /// Called again whenever the print dialog changes the printer, paper or orientation.
    override func knowsPageRange(_ range: NSRangePointer) -> Bool {
        if let info = NSPrintOperation.current?.printInfo { adopt(info) }
        range.pointee = NSRange(location: 1, length: document.pageCount)
        return true
    }

    override func rectForPage(_ page: Int) -> NSRect {
        NSRect(x: 0, y: CGFloat(page - 1) * paper.height, width: paper.width, height: paper.height)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        for index in 0 ..< document.pageCount {
            let sheet = rectForPage(index + 1)
            // Neighbouring sheets share an edge: only a real overlap counts.
            guard sheet.intersection(dirtyRect).height > 0.5, let page = document.page(at: index) else { continue }
            draw(page, on: sheet, in: context)
        }
    }

    private func draw(_ page: PDFPage, on sheet: NSRect, in context: CGContext) {
        for annotation in page.annotations where !annotation.shouldPrint { annotation.shouldDisplay = false }
        let box = page.bounds(for: .cropBox).size
        let turned = page.rotation % 180 != 0
        let displayed = turned ? CGSize(width: box.height, height: box.width) : box
        let place = PrintLayout.place(page: displayed, paper: paper, printable: printable)
        context.saveGState()
        defer { context.restoreGState() }
        context.clip(to: sheet)
        context.translateBy(x: sheet.midX, y: sheet.midY)
        context.scaleBy(x: userScale, y: userScale)
        context.translateBy(x: -sheet.midX, y: -sheet.midY)
        context.translateBy(x: sheet.minX + place.rect.minX, y: sheet.minY + place.rect.minY)
        if place.rotated {
            context.translateBy(x: place.rect.width, y: 0)
            context.rotate(by: .pi / 2)
        }
        context.scaleBy(x: place.scale, y: place.scale)
        context.clip(to: CGRect(origin: .zero, size: displayed))
        // Draws the crop box with its corner at the origin, the page's own rotation applied, annotations included.
        page.draw(with: .cropBox, to: context)
    }
}
#endif
