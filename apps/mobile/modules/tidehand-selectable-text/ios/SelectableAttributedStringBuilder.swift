import Foundation
import UIKit

struct SelectableSegmentInput {
  let text: String
  let style: String
  let indent: CGFloat
  let paragraphSpacingBefore: CGFloat
  let linkUrl: String?
}

struct SelectableThemePalette {
  let text: UIColor
  let textSecondary: UIColor
  let muted: UIColor
  let accent: UIColor
  let codeText: UIColor
  let codeBg: UIColor
  let quoteBorder: UIColor
  let selectionTint: UIColor

  static func from(dict: [String: Any]?) -> SelectableThemePalette {
    SelectableThemePalette(
      text: parseColor(dict?["text"] as? String) ?? UIColor.label,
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

func sanitizeSelectableText(_ raw: String) -> String {
  if raw.isEmpty { return "" }
  return raw
    .replacingOccurrences(of: "\u{FFFC}", with: "")
    .replacingOccurrences(of: "\u{2060}", with: "")
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
}

func parseSelectableSegments(_ rawList: [[String: Any]]?) -> [SelectableSegmentInput] {
  guard let rawList = rawList else { return [] }
  var out: [SelectableSegmentInput] = []
  out.reserveCapacity(rawList.count)
  for item in rawList {
    guard let text = item["text"] as? String, !text.isEmpty else { continue }
    let style = (item["style"] as? String) ?? "body"
    let indent = CGFloat((item["indent"] as? NSNumber)?.doubleValue ?? 0)
    let spacingBefore = CGFloat((item["paragraphSpacingBefore"] as? NSNumber)?.doubleValue ?? 0)
    let linkUrl = item["linkUrl"] as? String
    out.append(
      SelectableSegmentInput(
        text: text,
        style: style,
        indent: max(0, indent),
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

private func resolveFont(size: CGFloat, weight: UIFont.Weight, italic: Bool = false, mono: Bool = false) -> UIFont {
  if mono {
    return UIFont.monospacedSystemFont(ofSize: size, weight: weight)
  }
  let base: UIFont
  switch weight {
  case .bold:
    base = UIFont(name: "Geist-Bold", size: size) ?? UIFont.systemFont(ofSize: size, weight: .bold)
  case .semibold:
    base = UIFont(name: "Geist-SemiBold", size: size) ?? UIFont.systemFont(ofSize: size, weight: .semibold)
  case .medium:
    base = UIFont(name: "Geist-Medium", size: size) ?? UIFont.systemFont(ofSize: size, weight: .medium)
  default:
    base = UIFont(name: "Geist-Regular", size: size) ?? UIFont.systemFont(ofSize: size, weight: .regular)
  }
  if italic {
    if let desc = base.fontDescriptor.withSymbolicTraits(base.fontDescriptor.symbolicTraits.union(.traitItalic)) {
      return UIFont(descriptor: desc, size: size)
    }
    return UIFont.italicSystemFont(ofSize: size)
  }
  return base
}

func buildSelectableAttributedString(
  segments: [SelectableSegmentInput],
  palette: SelectableThemePalette,
  baseFontSize: CGFloat,
  lineHeightOverride: CGFloat? = nil
) -> NSAttributedString {
  let clampedBase = max(11, min(32, baseFontSize))
  let result = NSMutableAttributedString()

  for seg in segments {
    var font: UIFont
    var color: UIColor = palette.text
    var bgColor: UIColor?
    var underline = false
    var strike = false
    var lineHeight = lineHeightOverride ?? max(22, clampedBase + 8)

    switch seg.style {
    case "heading1":
      let sz = clampedBase + 5
      font = resolveFont(size: sz, weight: .bold)
      lineHeight = sz + 8
    case "heading2":
      let sz = clampedBase + 3
      font = resolveFont(size: sz, weight: .bold)
      lineHeight = sz + 8
    case "heading3":
      let sz = clampedBase + 1.5
      font = resolveFont(size: sz, weight: .semibold)
      lineHeight = sz + 7
    case "bold":
      font = resolveFont(size: clampedBase, weight: .bold)
    case "italic":
      font = resolveFont(size: clampedBase, weight: .regular, italic: true)
    case "bold_italic":
      font = resolveFont(size: clampedBase, weight: .bold, italic: true)
    case "strike":
      font = resolveFont(size: clampedBase, weight: .regular)
      color = palette.muted
      strike = true
    case "inline_code":
      let sz = max(12, floor(clampedBase - 1.5))
      font = resolveFont(size: sz, weight: .regular, mono: true)
      color = palette.codeText
      bgColor = palette.codeBg
    case "code_block":
      let sz = max(12, floor(clampedBase - 2))
      font = resolveFont(size: sz, weight: .regular, mono: true)
      color = palette.codeText
      bgColor = palette.codeBg
      lineHeight = lineHeightOverride ?? (sz + 6)
    case "quote":
      font = resolveFont(size: clampedBase, weight: .regular)
      color = palette.textSecondary
    case "link":
      font = resolveFont(size: clampedBase, weight: .medium)
      color = palette.text
      underline = true
    case "mention":
      font = resolveFont(size: clampedBase, weight: .semibold)
      color = palette.accent
    case "muted":
      let sz = max(11.5, clampedBase - 2)
      font = resolveFont(size: sz, weight: .medium)
      color = palette.muted
      lineHeight = sz + 6
    default:
      font = resolveFont(size: clampedBase, weight: .regular)
    }

    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = lineHeight
    paragraph.maximumLineHeight = lineHeight + 6
    paragraph.lineBreakMode = .byWordWrapping
    if seg.indent > 0 {
      paragraph.firstLineHeadIndent = seg.indent
      paragraph.headIndent = seg.indent
    }
    if seg.paragraphSpacingBefore > 0 {
      paragraph.paragraphSpacingBefore = seg.paragraphSpacingBefore
    }

    var attrs: [NSAttributedString.Key: Any] = [
      .font: font,
      .foregroundColor: color,
      .paragraphStyle: paragraph,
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

    result.append(NSAttributedString(string: seg.text, attributes: attrs))
  }

  return result
}
