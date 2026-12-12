// make-icon.swift: draws the DevPDF app icon with CoreGraphics and writes the asset catalog.
//
//   swift scripts/make-icon.swift App/Sources/Assets.xcassets
//
// Design: bright red tile with a faint grid, circuit traces, a white page outline with a folded corner, and a freehand loop drawn by a stylus.
// iOS gets a full-bleed opaque square (the system masks it); macOS gets the rounded tile inside the 1024 grid, with a shadow.
// `s` is pixels per design unit: CoreGraphics shadows ignore the transform, so they scale by hand.
import AppKit

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: swift make-icon.swift <Assets.xcassets>\n".utf8))
    exit(1)
}
let catalog = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let space = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor { CGColor(srgbRed: CGFloat((hex >> 16) & 0xFF)/255, green: CGFloat((hex >> 8) & 0xFF)/255, blue: CGFloat(hex & 0xFF)/255, alpha: a) }
func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
struct Pal { var main, deep, top, bottom, fill, white: UInt32; var halo: CGFloat }
let palette = Pal(main: 0xFFE9E6, deep: 0xFFB3AC, top: 0xF93434, bottom: 0x8E1212, fill: 0x8A1010, white: 0xFFFFFF, halo: 0.16)

func base(_ ctx: CGContext, _ p: Pal, _ s: CGFloat, mac: Bool, traces: [[CGPoint]]) {
    ctx.translateBy(x: 0, y: 1024); ctx.scaleBy(x: 1, y: -1)
    ctx.setLineCap(.round); ctx.setLineJoin(.round)
    let tile = mac ? CGRect(x: 100, y: 100, width: 824, height: 824) : CGRect(x: 0, y: 0, width: 1024, height: 1024)
    let path = mac ? CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil) : CGPath(rect: tile, transform: nil)
    if mac {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -12*s), blur: 28*s, color: color(0, 0.45))
        ctx.addPath(path); ctx.setFillColor(color(p.bottom)); ctx.fillPath(); ctx.restoreGState()
    }
    ctx.addPath(path); ctx.clip()
    ctx.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(p.top), color(p.bottom)] as CFArray, locations: [0,1])!, start: pt(0,tile.minY), end: pt(0,tile.maxY), options: [])
    ctx.drawRadialGradient(CGGradient(colorsSpace: space, colors: [color(p.main,p.halo), color(p.main,0)] as CFArray, locations: [0,1])!, startCenter: pt(512,500), startRadius: 0, endCenter: pt(512,500), endRadius: 450, options: [])
    ctx.setStrokeColor(color(p.main, 0.07)); ctx.setLineWidth(2)
    for g in stride(from: tile.minX, through: tile.maxX, by: 64) { ctx.move(to: pt(g,tile.minY)); ctx.addLine(to: pt(g,tile.maxY)); ctx.move(to: pt(tile.minX,g)); ctx.addLine(to: pt(tile.maxX,g)) }
    ctx.strokePath()
    for t in traces {
        ctx.addLines(between: t); ctx.setStrokeColor(color(p.deep, 0.9)); ctx.setLineWidth(11); ctx.strokePath()
        let n = CGRect(x: t.last!.x-18, y: t.last!.y-18, width: 36, height: 36)
        ctx.setFillColor(color(p.bottom)); ctx.fillEllipse(in: n)
        ctx.setStrokeColor(color(p.main)); ctx.setLineWidth(9); ctx.strokeEllipse(in: n)
    }
}
func neon(_ ctx: CGContext, _ path: CGPath, _ c: UInt32, _ w: CGFloat, _ blur: CGFloat, _ glow: UInt32, _ s: CGFloat) {
    ctx.saveGState(); ctx.setShadow(offset: .zero, blur: blur*s, color: color(glow, 0.95))
    ctx.addPath(path); ctx.setStrokeColor(color(c)); ctx.setLineWidth(w); ctx.strokePath(); ctx.restoreGState()
}
func line(_ ctx: CGContext, _ a: CGPoint, _ b: CGPoint, _ c: CGColor, _ w: CGFloat) { ctx.addLines(between: [a,b]); ctx.setStrokeColor(c); ctx.setLineWidth(w); ctx.strokePath() }

func draw(_ ctx: CGContext, _ s: CGFloat, mac: Bool) {
    let p = palette, glow: UInt32 = 0xFFB0A8
    base(ctx, p, s, mac: mac, traces: [[pt(330,400),pt(250,400),pt(210,360)],[pt(330,560),pt(230,560)],[pt(330,700),pt(270,700),pt(230,740)],[pt(470,795),pt(470,860)]])
    let g = CGRect(x: 330, y: 230, width: 380, height: 565), f: CGFloat = 95
    let o = CGMutablePath(); o.move(to: pt(g.maxX-f,g.minY)); o.addLine(to: pt(g.maxX,g.minY+f))
    o.addArc(tangent1End: pt(g.maxX,g.maxY), tangent2End: pt(g.minX,g.maxY), radius: 28); o.addArc(tangent1End: pt(g.minX,g.maxY), tangent2End: pt(g.minX,g.minY), radius: 28)
    o.addArc(tangent1End: pt(g.minX,g.minY), tangent2End: pt(g.maxX,g.minY), radius: 28); o.closeSubpath()
    ctx.addPath(o); ctx.setFillColor(color(p.fill,0.92)); ctx.fillPath(); neon(ctx, o, p.main, 13, 28, glow, s)
    ctx.addLines(between: [pt(g.maxX-f,g.minY),pt(g.maxX-f,g.minY+f),pt(g.maxX,g.minY+f)]); ctx.setStrokeColor(color(p.main)); ctx.setLineWidth(10); ctx.strokePath()
    line(ctx, pt(385,320), pt(540,320), color(p.main,0.95), 22)
    for (y,x,a) in [(390,630,0.55),(480,600,0.35),(550,560,0.35),(620,640,0.35),(690,520,0.35)] as [(CGFloat,CGFloat,CGFloat)] { line(ctx, pt(385,y), pt(x,y), color(p.main,a), 18) }
    let k = CGMutablePath(); k.move(to: pt(600,520)); k.addCurve(to: pt(400,590), control1: pt(560,470), control2: pt(400,500))
    k.addCurve(to: pt(590,655), control1: pt(400,660), control2: pt(530,670)); k.addCurve(to: pt(735,560), control1: pt(660,640), control2: pt(700,600))
    neon(ctx, k, p.white, 22, 34, glow, s)
    ctx.saveGState(); ctx.translateBy(x: 735, y: 560); ctx.rotate(by: -.pi/4)
    let b = CGPath(roundedRect: CGRect(x: 40, y: -30, width: 175, height: 60), cornerWidth: 30, cornerHeight: 30, transform: nil)
    ctx.saveGState(); ctx.setShadow(offset: CGSize(width: 0, height: -8*s), blur: 22*s, color: color(0,0.55)); ctx.addPath(b); ctx.setFillColor(color(0xFFFFFF)); ctx.fillPath(); ctx.restoreGState()
    ctx.saveGState(); ctx.addPath(b); ctx.clip()
    ctx.drawLinearGradient(CGGradient(colorsSpace: space, colors: [color(0xFFFFFF), color(0xFFC9C4)] as CFArray, locations: [0,1])!, start: pt(0,-30), end: pt(0,30), options: [])
    ctx.setFillColor(color(0xFF3B36)); ctx.fill(CGRect(x: 72, y: -30, width: 22, height: 60)); ctx.restoreGState()
    ctx.addLines(between: [pt(46,-27),pt(0,0),pt(46,27)]); ctx.closePath(); ctx.setFillColor(color(0xFFE3E0)); ctx.fillPath()
    ctx.restoreGState()
}

func render(_ size: Int, mac: Bool) -> Data {
    let alpha: CGImageAlphaInfo = mac ? .premultipliedLast : .noneSkipLast // iOS icons must be opaque
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: alpha.rawValue)!
    let s = CGFloat(size) / 1024
    ctx.interpolationQuality = .high
    ctx.scaleBy(x: s, y: s)
    draw(ctx, s, mac: mac)
    return NSBitmapImageRep(cgImage: ctx.makeImage()!).representation(using: .png, properties: [:])!
}

let iconSet = catalog.appendingPathComponent("AppIcon.appiconset", isDirectory: true)
try FileManager.default.createDirectory(at: iconSet, withIntermediateDirectories: true)
var images: [[String: String]] = [["filename": "ios-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"]]
try render(1024, mac: false).write(to: iconSet.appendingPathComponent("ios-1024.png"))
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let name = "mac-\(points)@\(scale)x.png"
        try render(points * scale, mac: true).write(to: iconSet.appendingPathComponent(name))
        images.append(["filename": name, "idiom": "mac", "scale": "\(scale)x", "size": "\(points)x\(points)"])
    }
}
let contents: [String: Any] = ["images": images, "info": ["author": "xcode", "version": 1]]
try JSONSerialization.data(withJSONObject: contents, options: [.prettyPrinted, .sortedKeys]).write(to: iconSet.appendingPathComponent("Contents.json"))
print("Wrote \(images.count) icon images to \(iconSet.path)")
