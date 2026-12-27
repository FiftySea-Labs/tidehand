import Foundation
import UIKit

struct SelectableSegmentInput {
  let text: String
  let style: String
  let indent: CGFloat
  let hangingIndent: CGFloat
  let paragraphSpacingBefore: CGFloat
  let linkUrl: String?
}

struct SelectableThemePalette {
  let text: UIColor
  let textStrong: UIColor
  let textSecondary: UIColor
  let muted: UIColor
  let accent: UIColor
  let codeText: UIColor
  let codeBg: UIColor
  let quoteBorder: UIColor
  let selectionTint: UIColor

  static func from(dict: [String: Any]?) -> SelectableThemePalette {
    let baseText = parseColor(dict?["text"] as? String) ?? UIColor.label
    return SelectableThemePalette(
      text: baseText,
      textStrong: parseColor(dict?["textStrong"] as? String) ?? baseText,
      textSecondary: parseColor(dict?["textSecondary"] as? String) ?? UIColor.secondaryLabel,
      muted: parseColor(dict?["muted"] as? String) ?? UIColor.tertiaryLabel,
      accent: parseColor(dict?["accent"] as? String) ?? UIColor.systemBlue,
      codeText: parseColor(dict?["codeText"] as? String) ?? UIColor.label,
      codeBg: parseColor(dict?["codeBg"] as? String) ?? UIColor.secondarySystemFill,
      quoteBorder: parseColor(dict?["quoteBorder"] as? String) ?? UIColor.separator,
      selectionTint: parseColor(dict?["selectionTint"] as? String) ?? UIColor.systemBlue
    )
  }
}

struct SelectableMenuActionInput {
  let id: String
  let title: String
}

private let listMarkerTabRegex: NSRegularExpression? = try? NSRegularExpression(
  pattern: "(^|\\n)([•◦]|\\d+\\.|\\[[ x]\\])\\t",
  options: []
)

func sanitizeSelectableText(_ raw: String) -> String {
  if raw.isEmpty { return "" }
  var clean = raw
    .replacingOccurrences(of: "\u{202F}\u{2060}", with: "")
    .replacingOccurrences(of: "\u{2060}\u{202F}", with: "")
    .replacingOccurrences(of: "\u{FFFC}", with: "")
    .replacingOccurrences(of: "\u{200B}", with: "")
    .replacingOccurrences(of: "\u{2060}", with: "")
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
  if clean.contains("\t"), let regex = listMarkerTabRegex {
    let range = NSRange(location: 0, length: (clean as NSString).length)
    clean = regex.stringByReplacingMatches(in: clean, options: [], range: range, withTemplate: "$1$2 ")
  }
  return clean
}

func resolvedSelectableDynamicTypeScale(compatibleWith traitCollection: UITraitCollection? = nil) -> CGFloat {
  let scaled = UIFontMetrics(forTextStyle: .body).scaledValue(for: 17.0, compatibleWith: traitCollection) / 17.0
  return max(0.85, min(1.35, scaled))
}

func parseSelectableSegments(_ rawList: [[String: Any]]?) -> [SelectableSegmentInput] {
  guard let rawList = rawList else { return [] }
  var out: [SelectableSegmentInput] = []
  out.reserveCapacity(rawList.count)
  for item in rawList {
    guard let text = item["text"] as? String, !text.isEmpty else { continue }
    let style = (item["style"] as? String) ?? "body"
    let indent = CGFloat((item["indent"] as? NSNumber)?.doubleValue ?? 0)
    let hangingIndent = CGFloat((item["hangingIndent"] as? NSNumber)?.doubleValue ?? 0)
    let spacingBefore = CGFloat((item["paragraphSpacingBefore"] as? NSNumber)?.doubleValue ?? 0)
    let linkUrl = item["linkUrl"] as? String
    out.append(
      SelectableSegmentInput(
        text: text,
        style: style,
        indent: max(0, indent),
        hangingIndent: max(0, hangingIndent),
        paragraphSpacingBefore: max(0, spacingBefore),
        linkUrl: linkUrl
      )
    )
  }
  return out
}

func parseMenuActions(_ rawList: [[String: Any]]?) -> [SelectableMenuActionInput] {
  guard let rawList = rawList else { return [] }
  var out: [SelectableMenuActionInput] = []
  out.reserveCapacity(rawList.count)
  for item in rawList {
    guard
      let id = item["id"] as? String, !id.isEmpty,
      let title = item["title"] as? String, !title.isEmpty
    else { continue }
    out.append(SelectableMenuActionInput(id: id, title: title))
  }
  return out
}

func parseColor(_ raw: String?) -> UIColor? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
    return nil
  }
  if trimmed.hasPrefix("#") {
    let hex = String(trimmed.dropFirst())
    var value: UInt64 = 0
    guard Scanner(string: hex).scanHexInt64(&value) else { return nil }
    switch hex.count {
    case 3:
      let r = CGFloat((value & 0xF00) >> 8) / 15.0
      let g = CGFloat((value & 0x0F0) >> 4) / 15.0
      let b = CGFloat(value & 0x00F) / 15.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    case 6:
      let r = CGFloat((value & 0xFF0000) >> 16) / 255.0
      let g = CGFloat((value & 0x00FF00) >> 8) / 255.0
      let b = CGFloat(value & 0x0000FF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    case 8:
      let r = CGFloat((value & 0xFF000000) >> 24) / 255.0
      let g = CGFloat((value & 0x00FF0000) >> 16) / 255.0
      let b = CGFloat((value & 0x0000FF00) >> 8) / 255.0
      let a = CGFloat(value & 0x000000FF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: a)
    default:
      return nil
    }
  }
  if trimmed.hasPrefix("rgba(") || trimmed.hasPrefix("rgb(") {
    guard
      let open = trimmed.firstIndex(of: "("),
      let close = trimmed.lastIndex(of: ")")
    else { return nil }
    let body = trimmed[trimmed.index(after: open)..<close]
    let parts = body.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    guard parts.count >= 3,
          let r = Double(parts[0]),
          let g = Double(parts[1]),
          let b = Double(parts[2])
    else { return nil }
    let a = parts.count >= 4 ? (Double(parts[3]) ?? 1.0) : 1.0
    return UIColor(
      red: CGFloat(max(0, min(255, r)) / 255.0),
      green: CGFloat(max(0, min(255, g)) / 255.0),
      blue: CGFloat(max(0, min(255, b)) / 255.0),
      alpha: CGFloat(max(0, min(1, a)))
    )
  }
  return nil
}

/// Resolves iOS system fonts (`SF Pro` + `PingFang SC` cascade) matching React Native `<Text>`
/// in `RichMessageContent.tsx` so headings, tables, streaming text, and settled inline runs
/// share identical typeface geometry and CJK fallback weights.
private func resolveFont(size: CGFloat, weight: UIFont.Weight, italic: Bool = false, mono: Bool = false) -> UIFont {
  if mono {
    return UIFont.monospacedSystemFont(ofSize: size, weight: weight)
  }
  let base = UIFont.systemFont(ofSize: size, weight: weight)
  if italic {
    if let desc = base.fontDescriptor.withSymbolicTraits(base.fontDescriptor.symbolicTraits.union(.traitItalic)) {
      return UIFont(descriptor: desc, size: size)
    }
    return UIFont.italicSystemFont(ofSize: size)
  }
  return base
}

private struct SegmentRunMeta {
  let range: NSRange
  let lineHeight: CGFloat
  let fontLineHeight: CGFloat
  let fontSize: CGFloat
  let indent: CGFloat
  let hangingIndent: CGFloat
  let markerVisualWidth: CGFloat
  let paragraphSpacingBefore: CGFloat
}

func buildSelectableAttributedString(
  segments: [SelectableSegmentInput],
  palette: SelectableThemePalette,
  baseFontSize: CGFloat,
  lineHeightOverride: CGFloat? = nil,
  traitCollection: UITraitCollection? = nil
) -> NSAttributedString {
  let clampedBase = max(11, min(32, baseFontSize))
  let scale = resolvedSelectableDynamicTypeScale(compatibleWith: traitCollection)
  let baseFontRatio = max(1.0, clampedBase / 15.0)
  let scaledBase = clampedBase * scale
  let bodyLineHeight = (lineHeightOverride ?? max(24, clampedBase + 10)) * scale

  let result = NSMutableAttributedString()
  var runMetas: [SegmentRunMeta] = []
  runMetas.reserveCapacity(segments.count)

  // Pass 1: append styled runs and record layout metadata for per-paragraph style synthesis.
  for seg in segments {
    var font: UIFont
    var color: UIColor = palette.text
    var bgColor: UIColor?
    var underline = false
    var strike = false
    var lineHeight = bodyLineHeight
    var fontSize = scaledBase

    switch seg.style {
    case "heading1":
      let sz = (clampedBase + 6) * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .bold)
      color = palette.textStrong
      lineHeight = (clampedBase + 6 + 8) * scale
    case "heading2":
      let sz = (clampedBase + 4) * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .bold)
      color = palette.textStrong
      lineHeight = (clampedBase + 4 + 8) * scale
    case "heading3":
      let sz = (clampedBase + 2) * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .bold)
      color = palette.textStrong
      lineHeight = (clampedBase + 2 + 8) * scale
    case "heading4":
      let sz = clampedBase * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .semibold)
      color = palette.textStrong
      lineHeight = (clampedBase + 8) * scale
    case "heading5":
      let unscaled = max(12, clampedBase - 1)
      let sz = unscaled * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .semibold)
      color = palette.textSecondary
      lineHeight = (unscaled + 8) * scale
    case "heading6":
      let unscaled = max(12, clampedBase - 2)
      let sz = unscaled * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .semibold)
      color = palette.textSecondary
      lineHeight = (unscaled + 8) * scale
    case "bold":
      font = resolveFont(size: scaledBase, weight: .bold)
      color = palette.textStrong
    case "italic":
      font = resolveFont(size: scaledBase, weight: .regular, italic: true)
    case "bold_italic":
      font = resolveFont(size: scaledBase, weight: .bold, italic: true)
      color = palette.textStrong
    case "strike":
      font = resolveFont(size: scaledBase, weight: .regular)
      color = palette.muted
      strike = true
    case "inline_code":
      let sz = max(12, round(clampedBase * 0.84)) * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .regular, mono: true)
      color = palette.codeText
      bgColor = palette.codeBg
    case "code_block":
      let unscaled = max(12, floor(clampedBase - 2))
      let sz = unscaled * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .regular, mono: true)
      color = palette.codeText
      bgColor = palette.codeBg
      lineHeight = lineHeightOverride != nil ? bodyLineHeight : (unscaled + 6) * scale
    case "quote":
      font = resolveFont(size: scaledBase, weight: .regular)
      color = palette.textSecondary
    case "link":
      font = resolveFont(size: scaledBase, weight: .medium)
      color = palette.text
      underline = true
    case "mention":
      font = resolveFont(size: scaledBase, weight: .semibold)
      color = palette.accent
    case "list_marker":
      let unscaled = max(12, clampedBase - 1)
      let sz = unscaled * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .regular)
      color = palette.textSecondary
      lineHeight = bodyLineHeight
    case "muted_body":
      font = resolveFont(size: scaledBase, weight: .regular)
      color = palette.muted
      lineHeight = bodyLineHeight
    case "muted":
      let unscaled = max(11.5, clampedBase - 2)
      let sz = unscaled * scale
      fontSize = sz
      font = resolveFont(size: sz, weight: .medium)
      color = palette.muted
      lineHeight = lineHeightOverride != nil ? bodyLineHeight : (unscaled + 6) * scale
    default:
      font = resolveFont(size: scaledBase, weight: .regular)
    }

    var attrs: [NSAttributedString.Key: Any] = [
      .font: font,
      .foregroundColor: color,
    ]
    if let bg = bgColor {
      attrs[.backgroundColor] = bg
    }
    if underline {
      attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
      attrs[.underlineColor] = palette.quoteBorder
    }
    if strike {
      attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
    }
    if let urlStr = seg.linkUrl, !urlStr.isEmpty {
      if let directUrl = URL(string: urlStr) {
        attrs[.link] = directUrl
      } else if let encoded = urlStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
                let encodedUrl = URL(string: encoded) {
        attrs[.link] = encodedUrl
      }
    }

    let start = result.length
    if seg.style == "inline_code", bgColor != nil, seg.text.contains(" ") {
      // Avoid TextKit painting trailing wrapped whitespace with `.backgroundColor` to the right margin.
      var noBgAttrs = attrs
      noBgAttrs.removeValue(forKey: .backgroundColor)
      var tokenStart = seg.text.startIndex
      var inSpaces = seg.text[tokenStart] == " "
      var idx = seg.text.index(after: tokenStart)
      while idx < seg.text.endIndex {
        let isSpace = seg.text[idx] == " "
        if isSpace != inSpaces {
          let chunk = String(seg.text[tokenStart..<idx])
          result.append(NSAttributedString(string: chunk, attributes: inSpaces ? noBgAttrs : attrs))
          tokenStart = idx
          inSpaces = isSpace
        }
        idx = seg.text.index(after: idx)
      }
      let tail = String(seg.text[tokenStart..<seg.text.endIndex])
      result.append(NSAttributedString(string: tail, attributes: inSpaces ? noBgAttrs : attrs))
    } else {
      result.append(NSAttributedString(string: seg.text, attributes: attrs))
    }
    let len = result.length - start
    if len > 0 {
      var markerWidth: CGFloat = 0
      if seg.style == "list_marker" {
        let visibleMarker = seg.text.trimmingCharacters(in: CharacterSet(charactersIn: "\t"))
        if !visibleMarker.isEmpty {
          markerWidth = (visibleMarker as NSString).size(withAttributes: [.font: font]).width
        }
      }
      runMetas.append(
        SegmentRunMeta(
          range: NSRange(location: start, length: len),
          lineHeight: lineHeight,
          fontLineHeight: font.lineHeight,
          fontSize: fontSize,
          indent: seg.indent,
          hangingIndent: seg.hangingIndent,
          markerVisualWidth: markerWidth,
          paragraphSpacingBefore: seg.paragraphSpacingBefore
        )
      )
    }
  }

  // Pass 2: synthesize ONE authoritative NSParagraphStyle + RN-matched vertical baselineOffset
  // per '\n'-delimited paragraph so leading markers (`list_marker`, `muted`, `inline_code`) can
  // never shrink a paragraph's line height and hanging-indented lists align cleanly on tab stops.
  let nsFull = result.string as NSString
  let fullLen = nsFull.length
  var cursor = 0
  var metaStartIdx = 0

  while cursor < fullLen {
    let paraRange = nsFull.paragraphRange(for: NSRange(location: cursor, length: 0))
    let paraEnd = NSMaxRange(paraRange)
    let hasTrailingNewline = paraRange.length > 0 && nsFull.character(at: paraEnd - 1) == 10
    let contentEnd = (hasTrailingNewline && paraRange.length > 1) ? paraEnd - 1 : paraEnd
    let contentRange = NSRange(location: paraRange.location, length: max(0, contentEnd - paraRange.location))

    while metaStartIdx < runMetas.count && NSMaxRange(runMetas[metaStartIdx].range) <= paraRange.location {
      metaStartIdx += 1
    }

    var effectiveLineHeight: CGFloat = 0
    var maxFontLineHeight: CGFloat = 0
    var maxFontSize: CGFloat = 0
    var firstIndent: CGFloat = 0
    var hangingIndent: CGFloat = 0
    var markerVisualWidth: CGFloat = 0
    var spacingBefore: CGFloat = 0

    var idx = metaStartIdx
    while idx < runMetas.count {
      let meta = runMetas[idx]
      if meta.range.location >= contentEnd {
        break
      }
      if NSMaxRange(meta.range) > contentRange.location {
        effectiveLineHeight = max(effectiveLineHeight, meta.lineHeight)
        maxFontLineHeight = max(maxFontLineHeight, meta.fontLineHeight)
        maxFontSize = max(maxFontSize, meta.fontSize)
        firstIndent = max(firstIndent, meta.indent)
        hangingIndent = max(hangingIndent, meta.hangingIndent)
        markerVisualWidth = max(markerVisualWidth, meta.markerVisualWidth)
        if meta.range.location >= paraRange.location && meta.range.location < contentEnd {
          spacingBefore = max(spacingBefore, meta.paragraphSpacingBefore)
        }
      }
      idx += 1
    }

    if effectiveLineHeight <= 0 {
      effectiveLineHeight = bodyLineHeight
      maxFontSize = scaledBase
      maxFontLineHeight = resolveFont(size: scaledBase, weight: .regular).lineHeight
    }

    let paragraph = NSMutableParagraphStyle()
    // iOS 16+ UITextView defaults to TextKit 2 (NSTextLayoutManager), where combining
    // `.baselineOffset` with `minimumLineHeight` shrinks line fragments and shifts selection
    // highlight rects downward. Splitting extra leading between `minimumLineHeight` (top room)
    // and `lineSpacing` (bottom room) yields exact `effectiveLineHeight` baseline stepping,
    // vertically balanced CJK+Latin glyphs, and pixel-accurate drag-selection highlights.
    let naturalLineHeight = max(maxFontLineHeight, ceil(maxFontSize * 1.4))
    let extraLeading = max(0, effectiveLineHeight - naturalLineHeight)
    let splitLineSpacing = floor(extraLeading / 2.0)
    let targetFragmentHeight = effectiveLineHeight - splitLineSpacing
    paragraph.minimumLineHeight = targetFragmentHeight
    paragraph.maximumLineHeight = max(targetFragmentHeight, ceil(maxFontSize * 1.42))
    paragraph.lineSpacing = splitLineSpacing
    paragraph.lineBreakMode = .byWordWrapping

    let scaledFirstIndent = firstIndent * scale
    var scaledHangingIndent = hangingIndent * baseFontRatio * scale
    if hangingIndent > 0 && markerVisualWidth > 0 {
      scaledHangingIndent = max(scaledHangingIndent, ceil(markerVisualWidth + 6.0 * scale))
    }
    let headIndent = scaledFirstIndent + scaledHangingIndent
    if scaledFirstIndent > 0 {
      paragraph.firstLineHeadIndent = scaledFirstIndent
    }
    if headIndent > 0 {
      paragraph.headIndent = headIndent
    }
    if scaledHangingIndent > 0 {
      paragraph.tabStops = [NSTextTab(textAlignment: .left, location: headIndent, options: [:])]
    }
    if paraRange.location > 0 && spacingBefore > 0 {
      // Compensate for the preceding paragraph's last line omitting `lineSpacing` so
      // inter-item and inter-block baseline jumps match React Native `gap` values exactly.
      paragraph.paragraphSpacingBefore = spacingBefore * scale + splitLineSpacing
    }

    result.addAttribute(.paragraphStyle, value: paragraph, range: paraRange)

    cursor = paraEnd
  }

  return result
}
