// Распознавание текста на картинке встроенным в macOS Vision (локально, без сети).
// pia-ocr <файл> → строки текста сверху вниз в stdout. Ошибка — пустой вывод и код 1.
// Собирается сам при первой надобности (attachments.mjs) в runtime-bin/pia-ocr.
import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count > 1,
      let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else { exit(1) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["ru-RU", "en-US"]
request.usesLanguageCorrection = true
do { try VNImageRequestHandler(cgImage: image).perform([request]) } catch { exit(1) }
let lines = (request.results ?? [])
    .sorted { abs($0.boundingBox.midY - $1.boundingBox.midY) > 0.01 ? $0.boundingBox.midY > $1.boundingBox.midY : $0.boundingBox.minX < $1.boundingBox.minX }
    .compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: "\n"))
