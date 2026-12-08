import CoreGraphics

/// Where a PDF page goes on a sheet of paper (Update010). Pure geometry, so it is tested without a printer.
public struct PrintPlacement: Equatable, Sendable {
    /// The page's rectangle on the paper (after rotation), in points from the paper's bottom-left corner.
    public let rect: CGRect
    public let scale: CGFloat
    /// The page is turned 90° because its orientation differs from the paper's.
    public let rotated: Bool
}

public enum PrintLayout {
    /// Page and paper sizes this close (points) count as the same size.
    static let sameSizeTolerance: CGFloat = 3

    /// A page the size of the paper prints at 100%, so the printout has exactly the PDF's own margins. Any other page is scaled to fit inside the printable area. Both are centred on the paper.
    /// - Parameters:
    ///   - page: the displayed page size (crop box, page rotation applied).
    ///   - printable: the printer's imageable area on `paper`.
    public static func place(page: CGSize, paper: CGSize, printable: CGRect) -> PrintPlacement {
        guard page.width > 0, page.height > 0, paper.width > 0, paper.height > 0 else {
            return PrintPlacement(rect: CGRect(origin: .zero, size: paper), scale: 1, rotated: false)
        }
        let rotated = page.width != page.height && paper.width != paper.height && (page.width > page.height) != (paper.width > paper.height)
        let size = rotated ? CGSize(width: page.height, height: page.width) : page
        let sameSize = abs(size.width - paper.width) <= sameSizeTolerance && abs(size.height - paper.height) <= sameSizeTolerance
        var scale: CGFloat = 1
        if !sameSize {
            // The larger unprintable edge on each axis, used on both sides, keeps the page centred on the paper.
            let edgeX = max(0, printable.minX, paper.width - printable.maxX)
            let edgeY = max(0, printable.minY, paper.height - printable.maxY)
            let fit = min((paper.width - 2 * edgeX) / size.width, (paper.height - 2 * edgeY) / size.height)
            scale = fit > 0 ? fit : min(paper.width / size.width, paper.height / size.height)
        }
        let scaled = CGSize(width: size.width * scale, height: size.height * scale)
        let origin = CGPoint(x: (paper.width - scaled.width) / 2, y: (paper.height - scaled.height) / 2)
        return PrintPlacement(rect: CGRect(origin: origin, size: scaled), scale: scale, rotated: rotated)
    }
}
