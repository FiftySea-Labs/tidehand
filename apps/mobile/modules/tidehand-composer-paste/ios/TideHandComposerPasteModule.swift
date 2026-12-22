import ExpoModulesCore
import Foundation
import ObjectiveC.runtime
import UIKit
import UniformTypeIdentifiers

private let kMinMaxPasteBytes: Int64 = 1024
private let kDefaultMaxPasteBytes: Int64 = 20 * 1024 * 1024
private let kHardCeilingMaxPasteBytes: Int64 = 100 * 1024 * 1024
private let kMaxPasteItemsPerAction = 10
private let kMaxPasteFilenameLength = 128
private let kStalePasteTempMaxAgeSec: TimeInterval = 24 * 60 * 60
private let kPreferredImageTypeIdentifiers: [String] = [
  UTType.jpeg.identifier,
  UTType.png.identifier,
  UTType.heic.identifier,
  UTType.webP.identifier,
  UTType.gif.identifier,
]
private let kPreferredTypeIdentifiers: [String] = kPreferredImageTypeIdentifiers + [
  UTType.pdf.identifier,
]

/// Safely clamps a JS-supplied floating-point byte limit into `[1 KiB, 100 MiB]` before
/// converting to `Int64`, preventing Swift trap crashes on `>= Int64.max` or `NaN` values
/// and preventing fractional values `< 1` from truncating to `0`.
private func clampMaxPasteBytes(_ raw: Double?) -> Int64 {
  guard let value = raw, value.isFinite, value > 0 else {
    return kDefaultMaxPasteBytes
  }
  if value >= Double(kHardCeilingMaxPasteBytes) {
    return kHardCeilingMaxPasteBytes
  }
  if value <= Double(kMinMaxPasteBytes) {
    return kMinMaxPasteBytes
  }
  return Int64(value)
}

private enum ComposerPasteSwizzler {
  private static let installed: Bool = {
    guard let targetClass = NSClassFromString("RCTUITextView") else {
      return false
    }
    swizzleMethod(
      on: targetClass,
      original: #selector(UIResponder.canPerformAction(_:withSender:)),
      replacement: #selector(UITextView.th_composerCanPerformAction(_:withSender:))
    )
    swizzleMethod(
      on: targetClass,
      original: #selector(UIResponderStandardEditActions.paste(_:)),
      replacement: #selector(UITextView.th_composerPaste(_:))
    )
    return true
  }()

  static func ensureInstalled() {
    _ = installed
  }

  /// Ensures `targetClass` owns both selectors directly before exchanging implementations
  /// so unrelated `UITextView` subclasses outside React Native are never mutated.
  private static func swizzleMethod(on targetClass: AnyClass, original: Selector, replacement: Selector) {
    guard
      let origMethod = class_getInstanceMethod(targetClass, original),
      let replMethod = class_getInstanceMethod(UITextView.self, replacement)
    else {
      return
    }
    _ = class_addMethod(
      targetClass,
      original,
      method_getImplementation(origMethod),
      method_getTypeEncoding(origMethod)
    )
    _ = class_addMethod(
      targetClass,
      replacement,
      method_getImplementation(replMethod),
      method_getTypeEncoding(replMethod)
    )
    guard
      let ownOrig = class_getInstanceMethod(targetClass, original),
      let ownRepl = class_getInstanceMethod(targetClass, replacement)
    else {
      return
    }
    method_exchangeImplementations(ownOrig, ownRepl)
  }
}

private enum StalePasteTempPruner {
  private static let started: Bool = {
    DispatchQueue.global(qos: .utility).async {
      let pasteRoot = FileManager.default.temporaryDirectory
        .appendingPathComponent("tidehand-paste", isDirectory: true)
      guard let entries = try? FileManager.default.contentsOfDirectory(
        at: pasteRoot,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
      ) else {
        return
      }
      let cutoff = Date().addingTimeInterval(-kStalePasteTempMaxAgeSec)
      for entry in entries {
        let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey])
        let modified = values?.contentModificationDate ?? Date.distantPast
        if modified < cutoff {
          try? FileManager.default.removeItem(at: entry)
        }
      }
    }
    return true
  }()

  static func pruneOnce() {
    _ = started
  }
}

private func isImageTypeIdentifier(_ identifier: String) -> Bool {
  guard let utType = UTType(identifier) else { return false }
  return utType.conforms(to: .image)
}

private func isAttachableTypeIdentifier(_ identifier: String) -> Bool {
  guard let utType = UTType(identifier) else { return false }
  return utType.conforms(to: .image) || utType.conforms(to: .pdf)
}

private func isUserCancelledError(_ error: Error?) -> Bool {
  guard let nsErr = error as NSError? else { return false }
  if nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSUserCancelledError {
    return true
  }
  if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
    return true
  }
  // iOS Pasteboard daemon (`pasted`) reports Code=13 ("Operation not authorized.") when
  // the user declines paste access or the caller lacks a trusted paste token.
  if nsErr.domain == "PBErrorDomain" && nsErr.code == 13 {
    return true
  }
  if let underlying = nsErr.userInfo[NSUnderlyingErrorKey] as? Error {
    return isUserCancelledError(underlying)
  }
  return false
}

/// Uses metadata-only `UIPasteboard.general.types(forItemSet: nil)` so iOS 16+ NEVER
/// shows the system paste permission banner while focusing or opening the edit menu.
private func pasteboardMetadataHasAttachableMedia() -> Bool {
  guard let itemTypes = UIPasteboard.general.types(forItemSet: nil) else {
    return false
  }
  for typeList in itemTypes {
    for typeId in typeList {
      if isAttachableTypeIdentifier(typeId) {
        return true
      }
    }
  }
  return false
}

/// Returns the first pasteboard item index that advertises an image UTI together with
/// its candidate image UTIs ordered by preference (metadata-only, zero OS paste prompt).
private func findClipboardImageMetadataCandidates() -> (itemIndex: Int, typeIdentifiers: [String])? {
  guard let itemTypes = UIPasteboard.general.types(forItemSet: nil) else {
    return nil
  }
  for (idx, typeList) in itemTypes.enumerated() {
    let typeSet = Set(typeList)
    var ordered: [String] = []
    for preferred in kPreferredImageTypeIdentifiers {
      if typeSet.contains(preferred) {
        ordered.append(preferred)
      }
    }
    for candidate in typeList {
      if isImageTypeIdentifier(candidate) && !ordered.contains(candidate) {
        ordered.append(candidate)
      }
    }
    if !ordered.isEmpty {
      return (idx, ordered)
    }
  }
  return nil
}

private func pickBestTypeIdentifier(for provider: NSItemProvider) -> String? {
  for preferred in kPreferredTypeIdentifiers {
    if provider.hasItemConformingToTypeIdentifier(preferred) {
      return preferred
    }
  }
  for candidate in provider.registeredTypeIdentifiers {
    if isAttachableTypeIdentifier(candidate) {
      return candidate
    }
  }
  return nil
}

private func mimeAndExtension(for typeIdentifier: String) -> (mime: String, ext: String) {
  if let utType = UTType(typeIdentifier) {
    let mime = utType.preferredMIMEType ?? (utType.conforms(to: .pdf) ? "application/pdf" : "image/png")
    let ext = utType.preferredFilenameExtension ?? (utType.conforms(to: .pdf) ? "pdf" : "png")
    return (mime, ext)
  }
  return ("application/octet-stream", "bin")
}

private func sanitizePasteFilename(_ raw: String?, fallbackExt: String) -> String {
  let safeExtRaw = fallbackExt.replacingOccurrences(of: "[^A-Za-z0-9]", with: "", options: .regularExpression)
  let safeExt = safeExtRaw.isEmpty ? "bin" : String(safeExtRaw.prefix(12))
  let generated = "pasted-\(Int(Date().timeIntervalSince1970 * 1000)).\(safeExt)"

  let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty ||
    trimmed == "." ||
    trimmed == ".." ||
    trimmed.contains("/") ||
    trimmed.contains("\\") ||
    trimmed.contains("\u{0}") {
    return generated
  }

  let replaced = trimmed.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
  if replaced.isEmpty ||
    replaced == "." ||
    replaced == ".." ||
    replaced.hasPrefix(".") ||
    replaced.contains("..") ||
    replaced.allSatisfy({ $0 == "." || $0 == "_" || $0 == "-" }) {
    return generated
  }

  let nsReplaced = replaced as NSString
  let existingExt = nsReplaced.pathExtension
  let extToUse = existingExt.isEmpty ? safeExt : String(existingExt.prefix(12))
  let stemRaw = existingExt.isEmpty ? replaced : nsReplaced.deletingPathExtension
  let maxStemLen = max(1, kMaxPasteFilenameLength - extToUse.count - 1)
  let stem = String(stemRaw.prefix(maxStemLen))
  if stem.isEmpty || stem.hasPrefix(".") || stem.allSatisfy({ $0 == "." || $0 == "_" || $0 == "-" }) {
    return generated
  }
  return "\(stem).\(extToUse)"
}

/// Copies an `NSItemProvider` representation into an isolated `<tmp>/tidehand-paste/<uuid>/` slot
/// without decoding a full `UIImage` bitmap or bridging Base64 through JS.
/// Falls back to `loadDataRepresentation` when an app publishes raw in-memory pasteboard bytes
/// without file-provider backing, and guarantees single-settlement of `completion`.
private func copyItemProviderToTempFile(
  provider: NSItemProvider,
  typeId: String,
  limitBytes: Int64,
  completion: @escaping (_ file: [String: Any]?, _ error: [String: Any]?) -> Void
) {
  let (mimeType, fallbackExt) = mimeAndExtension(for: typeId)
  let suggestedName = sanitizePasteFilename(provider.suggestedName, fallbackExt: fallbackExt)

  let settleQueue = DispatchQueue(label: "com.fiftysea.tidehand.composerpaste.item.settle")
  var settled = false
  let completeOnce: ([String: Any]?, [String: Any]?) -> Void = { file, error in
    var shouldInvoke = false
    settleQueue.sync {
      if !settled {
        settled = true
        shouldInvoke = true
      }
    }
    if shouldInvoke {
      completion(file, error)
    }
  }

  let fallbackLoadData: (_ initialError: String?) -> Void = { initialError in
    provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, dataError in
      if isUserCancelledError(dataError) {
        completeOnce(nil, nil)
        return
      }
      guard let data = data, dataError == nil, !data.isEmpty else {
        completeOnce(nil, [
          "code": "READ_FAILED",
          "message": dataError?.localizedDescription ?? initialError ?? "Failed to read pasted file.",
          "fileName": suggestedName,
        ])
        return
      }
      let dataSize = Int64(data.count)
      if dataSize > limitBytes {
        completeOnce(nil, [
          "code": "FILE_TOO_LARGE",
          "message": "Pasted file exceeds size limit.",
          "fileName": suggestedName,
          "bytes": dataSize,
          "maxBytes": limitBytes,
        ])
        return
      }
      var createdDir: URL?
      do {
        let destDir = FileManager.default.temporaryDirectory
          .appendingPathComponent("tidehand-paste", isDirectory: true)
          .appendingPathComponent(UUID().uuidString, isDirectory: true)
        createdDir = destDir
        try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
        let destUrl = destDir.appendingPathComponent(suggestedName)
        try data.write(to: destUrl, options: [.atomic])
        completeOnce([
          "uri": destUrl.absoluteString,
          "name": suggestedName,
          "mimeType": mimeType,
          "bytes": dataSize,
        ], nil)
      } catch let writeErr {
        if let dir = createdDir {
          try? FileManager.default.removeItem(at: dir)
        }
        completeOnce(nil, [
          "code": "READ_FAILED",
          "message": writeErr.localizedDescription,
          "fileName": suggestedName,
        ])
      }
    }
  }

  provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
    if isUserCancelledError(error) {
      completeOnce(nil, nil)
      return
    }
    guard let sourceUrl = url, error == nil else {
      fallbackLoadData(error?.localizedDescription)
      return
    }

    // Copy synchronously inside the callback before iOS deletes the temporary source URL.
    var createdDir: URL?
    do {
      let attrs = try FileManager.default.attributesOfItem(atPath: sourceUrl.path)
      guard (attrs[.type] as? FileAttributeType) == .typeRegular else {
        completeOnce(nil, [
          "code": "READ_FAILED",
          "message": "Pasted item is not a regular file.",
          "fileName": suggestedName,
        ])
        return
      }
      let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
      if size <= 0 {
        fallbackLoadData("Pasted file is empty.")
        return
      }
      if size > limitBytes {
        completeOnce(nil, [
          "code": "FILE_TOO_LARGE",
          "message": "Pasted file exceeds size limit.",
          "fileName": suggestedName,
          "bytes": size,
          "maxBytes": limitBytes,
        ])
        return
      }

      let destDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("tidehand-paste", isDirectory: true)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
      createdDir = destDir
      try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
      let finalName = sanitizePasteFilename(sourceUrl.lastPathComponent, fallbackExt: fallbackExt)
      let destUrl = destDir.appendingPathComponent(finalName)
      try FileManager.default.copyItem(at: sourceUrl, to: destUrl)

      let copiedAttrs = try FileManager.default.attributesOfItem(atPath: destUrl.path)
      let copiedSize = (copiedAttrs[.size] as? NSNumber)?.int64Value ?? size
      if copiedSize <= 0 {
        try? FileManager.default.removeItem(at: destDir)
        completeOnce(nil, [
          "code": "READ_FAILED",
          "message": "Pasted file is empty.",
          "fileName": finalName,
        ])
        return
      }
      if copiedSize > limitBytes {
        try? FileManager.default.removeItem(at: destDir)
        completeOnce(nil, [
          "code": "FILE_TOO_LARGE",
          "message": "Pasted file exceeds size limit.",
          "fileName": finalName,
          "bytes": copiedSize,
          "maxBytes": limitBytes,
        ])
        return
      }

      completeOnce([
        "uri": destUrl.absoluteString,
        "name": finalName,
        "mimeType": mimeType,
        "bytes": copiedSize,
      ], nil)
    } catch let copyErr {
      if let dir = createdDir {
        try? FileManager.default.removeItem(at: dir)
      }
      completeOnce(nil, [
        "code": "READ_FAILED",
        "message": copyErr.localizedDescription,
        "fileName": suggestedName,
      ])
    }
  }
}

public final class TideHandComposerPasteModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandComposerPaste")

    // Reads raw compressed image bytes from UIPasteboard.general on the main thread (which
    // honors UIKit thread affinity and properly presents the iOS 16+ "Allow Paste" prompt
    // without triggering `PBErrorDomain Code=13` from programmatic `NSItemProvider` reads),
    // then writes the raw bytes off-main-thread into an isolated temp file without UIImage
    // bitmap decoding, lossless PNG bloat, or Base64 bridge copies.
    AsyncFunction("readClipboardImageToFileAsync") { (maxBytes: Double, promise: Promise) in
      StalePasteTempPruner.pruneOnce()
      let limitBytes = clampMaxPasteBytes(maxBytes)

      guard let candidates = findClipboardImageMetadataCandidates() else {
        promise.resolve(["status": "empty"])
        return
      }

      let indexSet = IndexSet(integer: candidates.itemIndex)
      var matchedData: Data?
      var matchedTypeId: String?

      for typeId in candidates.typeIdentifiers {
        if let values = UIPasteboard.general.data(forPasteboardType: typeId, inItemSet: indexSet),
           let data = values.first,
           !data.isEmpty {
          matchedData = data
          matchedTypeId = typeId
          break
        }
      }

      guard let data = matchedData, let typeId = matchedTypeId else {
        // User tapped "Don't Allow Paste" or clipboard cleared before read.
        promise.resolve(["status": "empty"])
        return
      }

      let (mimeType, fallbackExt) = mimeAndExtension(for: typeId)
      let fileName = sanitizePasteFilename("clipboard-\(Int(Date().timeIntervalSince1970 * 1000))", fallbackExt: fallbackExt)
      let dataSize = Int64(data.count)
      if dataSize > limitBytes {
        promise.resolve([
          "status": "error",
          "error": [
            "code": "FILE_TOO_LARGE",
            "message": "Pasted file exceeds size limit.",
            "fileName": fileName,
            "bytes": dataSize,
            "maxBytes": limitBytes,
          ],
        ])
        return
      }

      DispatchQueue.global(qos: .userInitiated).async {
        var createdDir: URL?
        do {
          let destDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tidehand-paste", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
          createdDir = destDir
          try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
          let destUrl = destDir.appendingPathComponent(fileName)
          try data.write(to: destUrl, options: [.atomic])
          promise.resolve([
            "status": "ok",
            "file": [
              "uri": destUrl.absoluteString,
              "name": fileName,
              "mimeType": mimeType,
              "bytes": dataSize,
            ],
          ])
        } catch let writeErr {
          if let dir = createdDir {
            try? FileManager.default.removeItem(at: dir)
          }
          promise.resolve([
            "status": "error",
            "error": [
              "code": "READ_FAILED",
              "message": writeErr.localizedDescription,
              "fileName": fileName,
            ],
          ])
        }
      }
    }.runOnQueue(.main)

    View(TideHandComposerPasteView.self) {
      Prop("enabled") { (view: TideHandComposerPasteView, enabled: Bool?) in
        view.isPasteEnabled = enabled ?? true
      }

      Prop("maxBytes") { (view: TideHandComposerPasteView, maxBytes: Double?) in
        view.maxBytes = clampMaxPasteBytes(maxBytes)
      }

      Events("onPasteFiles", "onPasteError")
    }
  }
}

public final class TideHandComposerPasteView: ExpoView {
  let onPasteFiles = EventDispatcher()
  let onPasteError = EventDispatcher()
  var isPasteEnabled: Bool = true
  var maxBytes: Int64 = kDefaultMaxPasteBytes

  public required init(appContext: AppContext? = nil) {
    ComposerPasteSwizzler.ensureInstalled()
    StalePasteTempPruner.pruneOnce()
    super.init(appContext: appContext)
  }

  static func findEnclosing(from view: UIView) -> TideHandComposerPasteView? {
    var cursor: UIView? = view.superview
    while let current = cursor {
      if let pasteView = current as? TideHandComposerPasteView {
        return pasteView
      }
      cursor = current.superview
    }
    return nil
  }

  func handlePasteFromPasteboard() -> Bool {
    guard isPasteEnabled else { return false }
    let providers = UIPasteboard.general.itemProviders
    var matched: [(NSItemProvider, String)] = []
    for provider in providers {
      if matched.count >= kMaxPasteItemsPerAction {
        break
      }
      if let typeId = pickBestTypeIdentifier(for: provider) {
        matched.append((provider, typeId))
      }
    }
    guard !matched.isEmpty else {
      return false
    }

    let limitBytes = maxBytes
    let group = DispatchGroup()
    let syncQueue = DispatchQueue(label: "com.fiftysea.tidehand.composerpaste.collect")
    var collectedFiles: [[String: Any]] = []
    var firstError: [String: Any]?

    for (provider, typeId) in matched {
      group.enter()
      copyItemProviderToTempFile(provider: provider, typeId: typeId, limitBytes: limitBytes) { file, error in
        defer { group.leave() }
        syncQueue.sync {
          if let file = file {
            collectedFiles.append(file)
          } else if let error = error, firstError == nil {
            firstError = error
          }
        }
      }
    }

    group.notify(queue: .main) { [weak self] in
      guard let self = self else { return }
      if !collectedFiles.isEmpty {
        self.onPasteFiles(["files": collectedFiles])
      }
      if let err = firstError {
        self.onPasteError(err)
      }
    }
    return true
  }
}

private extension UITextView {
  @objc func th_composerCanPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if self.window != nil,
       action == #selector(UIResponderStandardEditActions.paste(_:)),
       let pasteView = TideHandComposerPasteView.findEnclosing(from: self),
       pasteView.isPasteEnabled,
       pasteboardMetadataHasAttachableMedia() {
      return true
    }
    return th_composerCanPerformAction(action, withSender: sender)
  }

  @objc func th_composerPaste(_ sender: Any?) {
    if self.window != nil,
       let pasteView = TideHandComposerPasteView.findEnclosing(from: self),
       pasteView.isPasteEnabled,
       pasteboardMetadataHasAttachableMedia(),
       pasteView.handlePasteFromPasteboard() {
      return
    }
    th_composerPaste(sender)
  }
}
