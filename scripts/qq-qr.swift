import Foundation
import CoreImage
import CoreGraphics

let filter = CIFilter(name: "CIQRCodeGenerator")!
filter.setValue(FileHandle.standardInput.readDataToEndOfFile(), forKey: "inputMessage")
filter.setValue("M", forKey: "inputCorrectionLevel")
guard let image = filter.outputImage else { exit(1) }
let context = CIContext(options: [.useSoftwareRenderer: true])
let color = CGColorSpaceCreateDeviceRGB()
let width = Int(image.extent.width)
guard width <= 180 else { exit(1) }
let extent = image.extent.insetBy(dx: -4, dy: -4)
let canvas = image.composited(over: CIImage(color: .white)).cropped(to: extent)
if CommandLine.arguments.contains("--png") {
    let output = canvas.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
    guard let data = context.pngRepresentation(of: output, format: .RGBA8, colorSpace: color) else { exit(1) }
    FileHandle.standardOutput.write(data)
} else {
    let size = Int(extent.width)
    var rgba = [UInt8](repeating: 255, count: size * (size + 1) * 4)
    context.render(canvas, toBitmap: &rgba, rowBytes: size * 4, bounds: extent, format: .RGBA8, colorSpace: color)
    guard rgba.contains(0) && rgba.contains(255) else { exit(1) }
    for y in stride(from: 0, to: size, by: 2) {
        var line = "\u{1b}[30;47m"
        for x in 0..<size {
            let top = rgba[((size - 1 - y) * size + x) * 4] < 128
            let bottom = y + 1 < size && rgba[((size - 2 - y) * size + x) * 4] < 128
            line += top ? (bottom ? "█" : "▀") : (bottom ? "▄" : " ")
        }
        print(line + "\u{1b}[0m")
    }
}
