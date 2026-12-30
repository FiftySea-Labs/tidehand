import CryptoKit
import ExpoModulesCore
import Foundation
#if canImport(ImageIO)
import ImageIO
#endif
import Security
import UIKit

private let defaultLiveActivityAppGroupId = "group.com.fiftysea.tidehand.mobile"
private let liveActivityAvatarsDirName = "live-activity-avatars"
private let sourceAvatarCacheSubdir = "tidehand-avatars"
private let maxCachedLiveActivityAvatarFiles = 48
private let maxLiveActivitySourceAvatarBytes: Int64 = 512 * 1024
private let liveActivityAvatarPixelSize: CGFloat = 128

/// Synchronizes per-host 32-byte `pushSealSecret` values into the shared Keychain
/// Access Group, localized notification preferences, and pre-rendered 128x128 entity
/// avatar PNGs into the App Group container so `TideHandNotificationService` can
/// decrypt and style Communication Notifications without waking JS (M14 §7).
public final class TideHandPushSealModule: Module {
  private let service = "com.fiftysea.tidehand.mobile.push-seal"
  private let prefsFileName = "notification-prefs.json"
  private let avatarsDirName = "notification-avatars"
  private let liveActivityCacheQueue = DispatchQueue(
    label: "com.fiftysea.tidehand.live-activity-avatar-cache",
    qos: .utility
  )

  public func definition() -> ModuleDefinition {
    Name("TideHandPushSeal")

    AsyncFunction("setHostSecret") { (hostId: String, secretB64u: String) in
      guard let data = secretB64u.data(using: .utf8), !hostId.isEmpty else { return }
      var query = self.baseQuery(hostId: hostId)
      SecItemDelete(query as CFDictionary)
      query[kSecValueData as String] = data
      query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      SecItemAdd(query as CFDictionary, nil)
    }

    AsyncFunction("deleteHostSecret") { (hostId: String) in
      guard !hostId.isEmpty else { return }
      let query = self.baseQuery(hostId: hostId)
      SecItemDelete(query as CFDictionary)
      self.deleteHostAvatars(hostId: hostId)
    }

    AsyncFunction("getPushEnvironment") { () -> String in
      return self.detectApnsEnvironment()
    }

    AsyncFunction("syncNotificationPreferences") { (prefs: [String: Any]) in
      guard let container = self.appGroupContainerUrl() else { return }
      let url = container.appendingPathComponent(self.prefsFileName)
      guard JSONSerialization.isValidJSONObject(prefs),
            let data = try? JSONSerialization.data(withJSONObject: prefs) else {
        return
      }
      try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    AsyncFunction("syncNotificationAvatars") { (hostId: String, entries: [[String: Any]]) in
      guard !hostId.isEmpty, let hostDir = self.hostAvatarDirUrl(hostId: hostId) else { return }
      let fm = FileManager.default
      try? fm.createDirectory(at: hostDir, withIntermediateDirectories: true)

      var activeFiles = Set<String>()
      for entry in entries {
        autoreleasepool {
          guard let entityKey = entry["entityKey"] as? String, !entityKey.isEmpty else { return }
          let fileName = "\(Self.stableKeyHash(entityKey)).png"
          activeFiles.insert(fileName)
          guard let pngData = NotificationAvatarRasterizer.renderPng(entry: entry, size: 128) else { return }
          let fileUrl = hostDir.appendingPathComponent(fileName)
          try? pngData.write(to: fileUrl, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
      }

      if let existing = try? fm.contentsOfDirectory(at: hostDir, includingPropertiesForKeys: nil) {
        for url in existing where !activeFiles.contains(url.lastPathComponent) {
          try? fm.removeItem(at: url)
        }
      }
    }

    AsyncFunction("cacheLiveActivityAvatar") { (fileName: String, entry: [String: Any], promise: Promise) in
      self.liveActivityCacheQueue.async {
        let saved = self.writeLiveActivityAvatar(fileName: fileName, entry: entry)
        promise.resolve(saved)
      }
    }
  }

  private func appGroupContainerUrl() -> URL? {
    let rawGroup = (Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let group = (rawGroup?.isEmpty == false ? rawGroup! : defaultLiveActivityAppGroupId)
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  }

  private static func sanitizeLiveActivityAvatarFileName(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    guard trimmed != ".", trimmed != "..", trimmed.count <= 48 else {
      return nil
    }
    let base = (trimmed as NSString).lastPathComponent
    guard base == trimmed, !base.hasPrefix("."), base.hasSuffix(".png") else { return nil }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
    guard base.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
      return nil
    }
    return base
  }

  private static func resolveAuthorizedLiveActivityImageURL(uri: String) -> URL? {
    let rawURL: URL
    if uri.hasPrefix("file://"), let parsed = URL(string: uri), parsed.isFileURL {
      rawURL = parsed
    } else if uri.hasPrefix("/") {
      rawURL = URL(fileURLWithPath: uri)
    } else {
      return nil
    }
    let canonicalSource = rawURL.resolvingSymlinksInPath().standardizedFileURL
    guard let cachesRoot = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
      return nil
    }
    let allowedRoot = cachesRoot
      .appendingPathComponent(sourceAvatarCacheSubdir, isDirectory: true)
      .resolvingSymlinksInPath()
      .standardizedFileURL
    let allowedPrefix = allowedRoot.path.hasSuffix("/") ? allowedRoot.path : "\(allowedRoot.path)/"
    guard canonicalSource.path.hasPrefix(allowedPrefix) else {
      return nil
    }
    guard let values = try? canonicalSource.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
          values.isRegularFile == true,
          let size = values.fileSize,
          size > 0,
          Int64(size) <= maxLiveActivitySourceAvatarBytes else {
      return nil
    }
    return canonicalSource
  }

  private func writeLiveActivityAvatar(fileName: String, entry: [String: Any]) -> String? {
    guard let safeName = Self.sanitizeLiveActivityAvatarFileName(fileName),
          let container = appGroupContainerUrl() else {
      return nil
    }
    let fm = FileManager.default
    let dir = container.appendingPathComponent(liveActivityAvatarsDirName, isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)

    var sanitizedEntry = entry
    if (entry["kind"] as? String) == "image" {
      guard let rawUri = entry["imageUri"] as? String,
            let authorizedUrl = Self.resolveAuthorizedLiveActivityImageURL(uri: rawUri) else {
        return nil
      }
      sanitizedEntry["imageUri"] = authorizedUrl.path
    }

    guard let pngData = NotificationAvatarRasterizer.renderPng(
      entry: sanitizedEntry,
      size: liveActivityAvatarPixelSize,
      strict: true
    ) else {
      return nil
    }

    let destination = dir.appendingPathComponent(safeName)
    do {
      try pngData.write(to: destination, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: destination.path)
      Self.pruneLiveActivityAvatarCache(in: dir)
      return safeName
    } catch {
      return nil
    }
  }

  private static func pruneLiveActivityAvatarCache(in dir: URL) {
    let keys: [URLResourceKey] = [.contentModificationDateKey]
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: dir,
      includingPropertiesForKeys: keys,
      options: [.skipsHiddenFiles]
    ), files.count > maxCachedLiveActivityAvatarFiles else {
      return
    }
    let sorted = files.sorted { lhs, rhs in
      let lDate = (try? lhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
      let rDate = (try? rhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
      return lDate > rDate
    }
    for stale in sorted.dropFirst(maxCachedLiveActivityAvatarFiles) {
      try? FileManager.default.removeItem(at: stale)
    }
  }

  private func hostAvatarDirUrl(hostId: String) -> URL? {
    guard let container = appGroupContainerUrl() else { return nil }
    return container
      .appendingPathComponent(avatarsDirName, isDirectory: true)
      .appendingPathComponent(Self.stableKeyHash(hostId), isDirectory: true)
  }

  private func deleteHostAvatars(hostId: String) {
    guard let dir = hostAvatarDirUrl(hostId: hostId) else { return }
    try? FileManager.default.removeItem(at: dir)
  }

  static func stableKeyHash(_ raw: String) -> String {
    let digest = SHA256.hash(data: Data(raw.utf8))
    return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
  }

  private func baseQuery(hostId: String) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: hostId,
    ]
    if let keychainGroup = Bundle.main.object(forInfoDictionaryKey: "TideHandKeychainAccessGroup") as? String,
       !keychainGroup.isEmpty,
       !keychainGroup.contains("$(") {
      query[kSecAttrAccessGroup as String] = keychainGroup
    } else if let group = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String, !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    return query
  }

  private func detectApnsEnvironment() -> String {
    if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
       let data = try? Data(contentsOf: url),
       let text = String(data: data, encoding: .isoLatin1) {
      if let keyRange = text.range(of: "<key>aps-environment</key>"),
         let start = text.range(of: "<string>", range: keyRange.upperBound..<text.endIndex),
         let end = text.range(of: "</string>", range: start.upperBound..<text.endIndex) {
        let value = text[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        if value == "development" || value == "production" {
          return value
        }
      }
    }
    #if DEBUG
    return "development"
    #else
    return "production"
    #endif
  }
}

/// CoreGraphics rasterizer turning TideHand avatar descriptors (`vector` preset layers,
/// `emoji`, `initials`, or local cached `image`) into 128x128 PNGs for the Notification
/// Service Extension.
enum NotificationAvatarRasterizer {
  static func renderPng(entry: [String: Any], size: CGFloat, strict: Bool = false) -> Data? {
    let kind = entry["kind"] as? String ?? "initials"
    let bgColor = parseHexColor(entry["bgHex"] as? String) ?? UIColor(red: 0.98, green: 0.90, blue: 0.89, alpha: 1)
    let fgColor = parseHexColor(entry["fgHex"] as? String) ?? UIColor(red: 0.79, green: 0.27, blue: 0.19, alpha: 1)

    if kind == "image" {
      if let uri = entry["imageUri"] as? String, let image = loadLocalImage(uri: uri) {
        return renderCroppedImage(image, size: size)
      }
      if strict { return nil }
    }

    let vectorLayers = entry["layers"] as? [[String: Any]]
    if strict && kind == "vector" && (vectorLayers?.isEmpty ?? true) {
      return nil
    }

    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format)
    let rendered = renderer.image { ctx in
      let cg = ctx.cgContext
      bgColor.setFill()
      cg.fill(CGRect(x: 0, y: 0, width: size, height: size))

      if kind == "vector", let layers = vectorLayers, !layers.isEmpty {
        // Apply optical inset for circular BOT portraits so ears/antennae breathe
        // inside circular masks (Dynamic Island, Lock Screen, Push); Flow badges
        // already draw their own 94x94 rounded frame.
        let entityKey = (entry["entityKey"] as? String) ?? ""
        let insetScale: CGFloat = entityKey.hasPrefix("flow:") ? 1.0 : 0.86
        drawVectorLayers(layers, in: cg, size: size, insetScale: insetScale)
      } else if kind == "emoji", let emoji = entry["emoji"] as? String, !emoji.isEmpty {
        drawCenteredText(emoji, font: UIFont.systemFont(ofSize: size * 0.54), color: fgColor, size: size)
      } else {
        let initial = (entry["initial"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "T"
        drawCenteredText(initial, font: UIFont.systemFont(ofSize: size * 0.46, weight: .semibold), color: fgColor, size: size)
      }
    }
    return rendered.pngData()
  }

  private static func loadLocalImage(uri: String) -> UIImage? {
    let fileURL: URL
    if uri.hasPrefix("file://"), let url = URL(string: uri), url.isFileURL {
      fileURL = url
    } else {
      fileURL = URL(fileURLWithPath: uri)
    }
    #if canImport(ImageIO)
    guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 256,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
    #else
    guard let data = try? Data(contentsOf: fileURL) else { return nil }
    return UIImage(data: data)
    #endif
  }

  private static func renderCroppedImage(_ image: UIImage, size: CGFloat) -> Data? {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format)
    let result = renderer.image { _ in
      let imgSize = image.size
      guard imgSize.width > 0, imgSize.height > 0 else { return }
      let scale = max(size / imgSize.width, size / imgSize.height)
      let drawW = imgSize.width * scale
      let drawH = imgSize.height * scale
      image.draw(in: CGRect(x: (size - drawW) / 2, y: (size - drawH) / 2, width: drawW, height: drawH))
    }
    return result.pngData()
  }

  private static func drawCenteredText(_ text: String, font: UIFont, color: UIColor, size: CGFloat) {
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
    let ns = text as NSString
    let textSize = ns.size(withAttributes: attrs)
    ns.draw(at: CGPoint(x: (size - textSize.width) / 2, y: (size - textSize.height) / 2), withAttributes: attrs)
  }

  private static func drawVectorLayers(
    _ layers: [[String: Any]],
    in cg: CGContext,
    size: CGFloat,
    insetScale: CGFloat = 1.0
  ) {
    cg.saveGState()
    let artScale = size / 100.0
    cg.scaleBy(x: artScale, y: artScale)
    if insetScale < 0.999 {
      cg.translateBy(x: 50, y: 50)
      cg.scaleBy(x: insetScale, y: insetScale)
      cg.translateBy(x: -50, y: -50)
    }

    for layer in layers {
      guard let d = layer["d"] as? String, !d.isEmpty else { continue }
      cg.saveGState()
      if let clip = layer["clip"] as? [String: Any], let clipD = clip["d"] as? String {
        let clipTransform = parseMatrix(clip["transform"] as? String)
        if let clipPath = parseSvgPath(clipD, transform: clipTransform) {
          cg.addPath(clipPath)
          cg.clip()
        }
      }
      if let opacity = layer["opacity"] as? Double {
        cg.setAlpha(CGFloat(max(0, min(1, opacity))))
      }
      let transform = parseMatrix(layer["transform"] as? String)
      if !transform.isIdentity {
        cg.concatenate(transform)
      }
      if let path = parseSvgPath(d, transform: .identity) {
        if let fill = layer["fill"] as? String, fill != "none", let fillColor = parseHexColor(fill) {
          cg.addPath(path)
          cg.setFillColor(fillColor.cgColor)
          cg.fillPath()
        }
        if let stroke = layer["stroke"] as? String, stroke != "none", let strokeColor = parseHexColor(stroke) {
          let width = (layer["strokeWidth"] as? Double) ?? 1.0
          if width > 0 {
            cg.addPath(path)
            cg.setStrokeColor(strokeColor.cgColor)
            cg.setLineWidth(CGFloat(width))
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            cg.strokePath()
          }
        }
      }
      cg.restoreGState()
    }
    cg.restoreGState()
  }

  private static func parseHexColor(_ raw: String?) -> UIColor? {
    guard var hex = raw?.trimmingCharacters(in: .whitespacesAndNewlines), hex.hasPrefix("#") else { return nil }
    hex.removeFirst()
    if hex.count == 3 {
      hex = hex.map { "\($0)\($0)" }.joined()
    }
    guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else { return nil }
    if hex.count == 6 {
      let r = CGFloat((value >> 16) & 0xFF) / 255.0
      let g = CGFloat((value >> 8) & 0xFF) / 255.0
      let b = CGFloat(value & 0xFF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1)
    } else {
      let r = CGFloat((value >> 24) & 0xFF) / 255.0
      let g = CGFloat((value >> 16) & 0xFF) / 255.0
      let b = CGFloat((value >> 8) & 0xFF) / 255.0
      let a = CGFloat(value & 0xFF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: a)
    }
  }

  private static func parseMatrix(_ raw: String?) -> CGAffineTransform {
    guard let raw, raw.hasPrefix("matrix("), raw.hasSuffix(")") else { return .identity }
    let inner = raw.dropFirst(7).dropLast(1)
    let nums = inner.split { $0 == " " || $0 == "," }.compactMap { Double($0) }
    guard nums.count == 6 else { return .identity }
    return CGAffineTransform(
      a: CGFloat(nums[0]),
      b: CGFloat(nums[1]),
      c: CGFloat(nums[2]),
      d: CGFloat(nums[3]),
      tx: CGFloat(nums[4]),
      ty: CGFloat(nums[5])
    )
  }

  /// Parses the SVG path commands emitted by `@tidehand/avatar-kit`
  /// (`M`, `L`, `H`, `h`, `V`, `v`, `Q`, `q`, `T`, `t`, `C`, `c`, `S`, `s`, `A`, `a`, `Z`, `z`).
  static func parseSvgPath(_ d: String, transform: CGAffineTransform = .identity) -> CGPath? {
    let path = CGMutablePath()
    let chars = Array(d.utf8)
    let count = chars.count
    var idx = 0
    var cx: CGFloat = 0
    var cy: CGFloat = 0
    var sx: CGFloat = 0
    var sy: CGFloat = 0
    var cmd: UInt8 = 0
    var prevCmd: UInt8 = 0
    var lastQuadCtrl = CGPoint.zero
    var lastCubicCtrl = CGPoint.zero

    func skipSeparators() {
      while idx < count {
        let c = chars[idx]
        if c == 32 || c == 9 || c == 10 || c == 13 || c == 44 { idx += 1 } else { break }
      }
    }

    func nextNumber() -> CGFloat? {
      skipSeparators()
      guard idx < count else { return nil }
      let start = idx
      if chars[idx] == 45 || chars[idx] == 43 { idx += 1 }
      var hasDigit = false
      while idx < count, chars[idx] >= 48 && chars[idx] <= 57 { hasDigit = true; idx += 1 }
      if idx < count && chars[idx] == 46 {
        idx += 1
        while idx < count, chars[idx] >= 48 && chars[idx] <= 57 { hasDigit = true; idx += 1 }
      }
      if hasDigit, idx < count, chars[idx] == 101 || chars[idx] == 69 {
        let expStart = idx
        idx += 1
        if idx < count, chars[idx] == 45 || chars[idx] == 43 { idx += 1 }
        var expDigits = false
        while idx < count, chars[idx] >= 48 && chars[idx] <= 57 { expDigits = true; idx += 1 }
        if !expDigits { idx = expStart }
      }
      guard hasDigit, let str = String(bytes: chars[start..<idx], encoding: .utf8), let val = Double(str) else {
        idx = start
        return nil
      }
      return CGFloat(val)
    }

    func nextFlag() -> Int? {
      skipSeparators()
      guard idx < count else { return nil }
      if chars[idx] == 48 { idx += 1; return 0 }
      if chars[idx] == 49 { idx += 1; return 1 }
      return nil
    }

    while idx < count {
      skipSeparators()
      guard idx < count else { break }
      let c = chars[idx]
      if (c >= 65 && c <= 90) || (c >= 97 && c <= 122) {
        cmd = c
        idx += 1
      } else if cmd == 0 {
        break
      }

      switch cmd {
      case 77, 109: // M / m
        guard let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let nx = cmd == 109 ? cx + x : x
        let ny = cmd == 109 ? cy + y : y
        path.move(to: CGPoint(x: nx, y: ny))
        cx = nx; cy = ny; sx = nx; sy = ny
        prevCmd = cmd
        cmd = cmd == 109 ? 108 : 76 // Subsequent pairs are L/l
      case 76, 108: // L / l
        guard let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let nx = cmd == 108 ? cx + x : x
        let ny = cmd == 108 ? cy + y : y
        path.addLine(to: CGPoint(x: nx, y: ny))
        cx = nx; cy = ny
        prevCmd = cmd
      case 72, 104: // H / h
        guard let x = nextNumber() else { idx = count; break }
        let nx = cmd == 104 ? cx + x : x
        path.addLine(to: CGPoint(x: nx, y: cy))
        cx = nx
        prevCmd = cmd
      case 86, 118: // V / v
        guard let y = nextNumber() else { idx = count; break }
        let ny = cmd == 118 ? cy + y : y
        path.addLine(to: CGPoint(x: cx, y: ny))
        cy = ny
        prevCmd = cmd
      case 81, 113: // Q / q
        guard let qx = nextNumber(), let qy = nextNumber(), let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let rel = cmd == 113
        let ctrl = CGPoint(x: rel ? cx + qx : qx, y: rel ? cy + qy : qy)
        let nx = rel ? cx + x : x
        let ny = rel ? cy + y : y
        path.addQuadCurve(to: CGPoint(x: nx, y: ny), control: ctrl)
        lastQuadCtrl = ctrl
        cx = nx; cy = ny
        prevCmd = cmd
      case 84, 116: // T / t (smooth quadratic Bézier)
        guard let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let rel = cmd == 116
        let hasPrevQuad = prevCmd == 81 || prevCmd == 113 || prevCmd == 84 || prevCmd == 116
        let ctrl = hasPrevQuad
          ? CGPoint(x: 2 * cx - lastQuadCtrl.x, y: 2 * cy - lastQuadCtrl.y)
          : CGPoint(x: cx, y: cy)
        let nx = rel ? cx + x : x
        let ny = rel ? cy + y : y
        path.addQuadCurve(to: CGPoint(x: nx, y: ny), control: ctrl)
        lastQuadCtrl = ctrl
        cx = nx; cy = ny
        prevCmd = cmd
      case 67, 99: // C / c
        guard let c1x = nextNumber(), let c1y = nextNumber(),
              let c2x = nextNumber(), let c2y = nextNumber(),
              let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let rel = cmd == 99
        let ctrl1 = CGPoint(x: rel ? cx + c1x : c1x, y: rel ? cy + c1y : c1y)
        let ctrl2 = CGPoint(x: rel ? cx + c2x : c2x, y: rel ? cy + c2y : c2y)
        let nx = rel ? cx + x : x
        let ny = rel ? cy + y : y
        path.addCurve(to: CGPoint(x: nx, y: ny), control1: ctrl1, control2: ctrl2)
        lastCubicCtrl = ctrl2
        cx = nx; cy = ny
        prevCmd = cmd
      case 83, 115: // S / s (smooth cubic Bézier)
        guard let c2x = nextNumber(), let c2y = nextNumber(),
              let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let rel = cmd == 115
        let hasPrevCubic = prevCmd == 67 || prevCmd == 99 || prevCmd == 83 || prevCmd == 115
        let ctrl1 = hasPrevCubic
          ? CGPoint(x: 2 * cx - lastCubicCtrl.x, y: 2 * cy - lastCubicCtrl.y)
          : CGPoint(x: cx, y: cy)
        let ctrl2 = CGPoint(x: rel ? cx + c2x : c2x, y: rel ? cy + c2y : c2y)
        let nx = rel ? cx + x : x
        let ny = rel ? cy + y : y
        path.addCurve(to: CGPoint(x: nx, y: ny), control1: ctrl1, control2: ctrl2)
        lastCubicCtrl = ctrl2
        cx = nx; cy = ny
        prevCmd = cmd
      case 65, 97: // A / a
        guard let rx = nextNumber(), let ry = nextNumber(), let rotDeg = nextNumber(),
              let largeArc = nextFlag(), let sweep = nextFlag(),
              let x = nextNumber(), let y = nextNumber() else { idx = count; break }
        let rel = cmd == 97
        let nx = rel ? cx + x : x
        let ny = rel ? cy + y : y
        addSvgArc(to: path, from: CGPoint(x: cx, y: cy), to: CGPoint(x: nx, y: ny), rx: rx, ry: ry, rotationDeg: rotDeg, largeArc: largeArc != 0, sweep: sweep != 0)
        cx = nx; cy = ny
        prevCmd = cmd
      case 90, 122: // Z / z
        path.closeSubpath()
        cx = sx; cy = sy
        prevCmd = cmd
        cmd = 0
      default:
        idx = count
      }
    }

    if transform.isIdentity { return path }
    var t = transform
    return path.copy(using: &t) ?? path
  }

  /// W3C SVG 1.1 F.6.5/F.6.6 endpoint-to-center elliptical arc conversion into cubic Béziers.
  private static func addSvgArc(
    to path: CGMutablePath,
    from p1: CGPoint,
    to p2: CGPoint,
    rx rawRx: CGFloat,
    ry rawRy: CGFloat,
    rotationDeg: CGFloat,
    largeArc: Bool,
    sweep: Bool
  ) {
    if p1 == p2 { return }
    var rx = abs(rawRx)
    var ry = abs(rawRy)
    if rx < 1e-6 || ry < 1e-6 {
      path.addLine(to: p2)
      return
    }
    let phi = rotationDeg * .pi / 180.0
    let cosPhi = cos(phi)
    let sinPhi = sin(phi)
    let dx2 = (p1.x - p2.x) / 2.0
    let dy2 = (p1.y - p2.y) / 2.0
    let x1p = cosPhi * dx2 + sinPhi * dy2
    let y1p = -sinPhi * dx2 + cosPhi * dy2

    let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
    if lambda > 1.0 {
      let s = sqrt(lambda)
      rx *= s
      ry *= s
    }

    let rx2 = rx * rx
    let ry2 = ry * ry
    let x1p2 = x1p * x1p
    let y1p2 = y1p * y1p
    let num = max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2)
    let den = rx2 * y1p2 + ry2 * x1p2
    let factor = den > 1e-12 ? sqrt(num / den) * (largeArc == sweep ? -1.0 : 1.0) : 0.0
    let cxp = factor * (rx * y1p / ry)
    let cyp = factor * (-ry * x1p / rx)

    let cx = cosPhi * cxp - sinPhi * cyp + (p1.x + p2.x) / 2.0
    let cy = sinPhi * cxp + cosPhi * cyp + (p1.y + p2.y) / 2.0

    func angleBetween(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
      let dot = ux * vx + uy * vy
      let len = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
      let clamped = max(-1.0, min(1.0, len > 1e-12 ? dot / len : 1.0))
      let sign: CGFloat = (ux * vy - uy * vx) < 0 ? -1.0 : 1.0
      return sign * acos(clamped)
    }

    let ux = (x1p - cxp) / rx
    let uy = (y1p - cyp) / ry
    let vx = (-x1p - cxp) / rx
    let vy = (-y1p - cyp) / ry
    let theta1 = angleBetween(1, 0, ux, uy)
    var dTheta = angleBetween(ux, uy, vx, vy)
    if !sweep && dTheta > 0 { dTheta -= 2.0 * .pi }
    if sweep && dTheta < 0 { dTheta += 2.0 * .pi }

    let segments = max(1, Int(ceil(abs(dTheta) / (.pi / 2.0))))
    let delta = dTheta / CGFloat(segments)
    let alpha = (4.0 / 3.0) * tan(delta / 4.0)

    for i in 0..<segments {
      let t1 = theta1 + CGFloat(i) * delta
      let t2 = t1 + delta
      let cos1 = cos(t1), sin1 = sin(t1)
      let cos2 = cos(t2), sin2 = sin(t2)
      let e1x = cos1 - alpha * sin1
      let e1y = sin1 + alpha * cos1
      let e2x = cos2 + alpha * sin2
      let e2y = sin2 - alpha * cos2

      func mapPoint(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        let sx = rx * x
        let sy = ry * y
        return CGPoint(x: cosPhi * sx - sinPhi * sy + cx, y: sinPhi * sx + cosPhi * sy + cy)
      }

      path.addCurve(to: mapPoint(cos2, sin2), control1: mapPoint(e1x, e1y), control2: mapPoint(e2x, e2y))
    }
  }
}
