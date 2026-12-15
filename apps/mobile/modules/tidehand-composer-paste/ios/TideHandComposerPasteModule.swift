import ExpoModulesCore
import Foundation
import ObjectiveC.runtime
import UIKit
import UniformTypeIdentifiers

private let kDefaultMaxPasteBytes: Int64 = 20 * 1024 * 1024
private let kMaxPasteItemsPerAction = 10
private let kStalePasteTempMaxAgeSec: TimeInterval = 24 * 60 * 60
private let kPreferredTypeIdentifiers: [String] = [
  UTType.jpeg.identifier,
  UTType.png.identifier,
  UTType.heic.identifier,
  UTType.webP.identifier,
  UTType.gif.identifier,
  UTType.pdf.identifier,
]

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

private func isAttachableTypeIdentifier(_ identifier: String) -> Bool {
  guard let utType = UTType(identifier) else { return false }
  return utType.conforms(to: .image) || utType.conforms(to: .pdf)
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
  let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  let base = trimmed.isEmpty ? "pasted-\(Int(Date().timeIntervalSince1970 * 1000))" : trimmed
  let safe = base.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
  if (safe as NSString).pathExtension.isEmpty {
    return "\(safe).\(fallbackExt)"
  }
  return safe
}

public final class TideHandComposerPasteModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandComposerPaste")

    View(TideHandComposerPasteView.self) {
      Prop("enabled") { (view: TideHandComposerPasteView, enabled: Bool?) in
        view.isPasteEnabled = enabled ?? true
      }

      Prop("maxBytes") { (view: TideHandComposerPasteView, maxBytes: Double?) in
        if let value = maxBytes, value > 0 {
          view.maxBytes = Int64(value)
        } else {
          view.maxBytes = kDefaultMaxPasteBytes
        }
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

  private static let staleTempPruned: Bool = {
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

  public required init(appContext: AppContext? = nil) {
    ComposerPasteSwizzler.ensureInstalled()
    _ = Self.staleTempPruned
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
      let (mimeType, fallbackExt) = mimeAndExtension(for: typeId)
      let suggestedName = sanitizePasteFilename(provider.suggestedName, fallbackExt: fallbackExt)

      provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
        defer { group.leave() }
        guard let sourceUrl = url, error == nil else {
          syncQueue.sync {
            if firstError == nil {
              firstError = [
                "code": "READ_FAILED",
                "message": error?.localizedDescription ?? "Failed to read pasted file.",
                "fileName": suggestedName,
              ]
            }
          }
          return
        }

        // Copy synchronously inside the callback before iOS deletes the temporary source URL.
        do {
          let attrs = try FileManager.default.attributesOfItem(atPath: sourceUrl.path)
          guard (attrs[.type] as? FileAttributeType) == .typeRegular else {
            syncQueue.sync {
              if firstError == nil {
                firstError = [
                  "code": "READ_FAILED",
                  "message": "Pasted item is not a regular file.",
                  "fileName": suggestedName,
                ]
              }
            }
            return
          }
          let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
          if size > limitBytes {
            syncQueue.sync {
              if firstError == nil {
                firstError = [
                  "code": "FILE_TOO_LARGE",
                  "message": "Pasted file exceeds size limit.",
                  "fileName": suggestedName,
                  "bytes": size,
                  "maxBytes": limitBytes,
                ]
              }
            }
            return
          }

          let destDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tidehand-paste", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
          try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
          let finalName = sanitizePasteFilename(sourceUrl.lastPathComponent, fallbackExt: fallbackExt)
          let destUrl = destDir.appendingPathComponent(finalName)
          try FileManager.default.copyItem(at: sourceUrl, to: destUrl)

          let copiedAttrs = try FileManager.default.attributesOfItem(atPath: destUrl.path)
          let copiedSize = (copiedAttrs[.size] as? NSNumber)?.int64Value ?? size
          if copiedSize > limitBytes {
            try? FileManager.default.removeItem(at: destDir)
            syncQueue.sync {
              if firstError == nil {
                firstError = [
                  "code": "FILE_TOO_LARGE",
                  "message": "Pasted file exceeds size limit.",
                  "fileName": finalName,
                  "bytes": copiedSize,
                  "maxBytes": limitBytes,
                ]
              }
            }
            return
          }

          syncQueue.sync {
            collectedFiles.append([
              "uri": destUrl.absoluteString,
              "name": finalName,
              "mimeType": mimeType,
              "bytes": copiedSize,
            ])
          }
        } catch let copyErr {
          syncQueue.sync {
            if firstError == nil {
              firstError = [
                "code": "READ_FAILED",
                "message": copyErr.localizedDescription,
                "fileName": suggestedName,
              ]
            }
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
    if action == #selector(UIResponderStandardEditActions.paste(_:)),
       let pasteView = TideHandComposerPasteView.findEnclosing(from: self),
       pasteView.isPasteEnabled,
       pasteboardMetadataHasAttachableMedia() {
      return true
    }
    return th_composerCanPerformAction(action, withSender: sender)
  }

  @objc func th_composerPaste(_ sender: Any?) {
    if let pasteView = TideHandComposerPasteView.findEnclosing(from: self),
       pasteView.isPasteEnabled,
       pasteboardMetadataHasAttachableMedia(),
       pasteView.handlePasteFromPasteboard() {
      return
    }
    th_composerPaste(sender)
  }
}
