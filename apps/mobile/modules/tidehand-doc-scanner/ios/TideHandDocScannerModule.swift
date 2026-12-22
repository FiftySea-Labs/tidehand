import ExpoModulesCore
import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(VisionKit)
import VisionKit
#endif

private let scanCacheRootName = "tidehand-scans"
private let scanJpegQuality: CGFloat = 0.88

private func resolveScanCacheRootUrl() -> URL? {
  FileManager.default
    .urls(for: .cachesDirectory, in: .userDomainMask)
    .first?
    .appendingPathComponent(scanCacheRootName, isDirectory: true)
}

#if canImport(UIKit)
private func resolveTopViewController() -> UIViewController? {
  let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
  let activeWindow =
    scenes.first(where: { $0.activationState == .foregroundActive })?.windows.first(where: { $0.isKeyWindow }) ??
    scenes.flatMap(\.windows).first(where: { $0.isKeyWindow }) ??
    scenes.flatMap(\.windows).first
  var top = activeWindow?.rootViewController
  while let presented = top?.presentedViewController {
    top = presented
  }
  while let current = top, current.isBeingDismissed {
    top = current.presentingViewController
  }
  return top
}
#endif

#if canImport(VisionKit) && canImport(UIKit)
private final class DocumentScannerDelegateProxy: NSObject, VNDocumentCameraViewControllerDelegate {
  private let maxPages: Int
  private let outputFormat: String
  private var onFinish: (([String: Any]) -> Void)?

  init(maxPages: Int, outputFormat: String, onFinish: @escaping ([String: Any]) -> Void) {
    self.maxPages = maxPages
    self.outputFormat = outputFormat
    self.onFinish = onFinish
    super.init()
  }

  private func completeOnce(_ payload: [String: Any]) {
    guard let callback = onFinish else { return }
    onFinish = nil
    callback(payload)
  }

  func failPresentation() {
    completeOnce([
      "cancelled": false,
      "fallbackRequired": true,
      "pages": [],
      "engine": "visionkit"
    ])
  }

  func cancelOnDestroy() {
    completeOnce([
      "cancelled": true,
      "pages": [],
      "engine": "visionkit"
    ])
  }

  func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
    controller.dismiss(animated: true) { [weak self] in
      self?.completeOnce([
        "cancelled": true,
        "pages": [],
        "engine": "visionkit"
      ])
    }
  }

  func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
    controller.dismiss(animated: true) { [weak self] in
      self?.completeOnce([
        "cancelled": false,
        "fallbackRequired": true,
        "pages": [],
        "engine": "visionkit"
      ])
    }
  }

  func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
    let totalCount = min(scan.pageCount, maxPages)

    controller.dismiss(animated: true) { [weak self] in
      guard let self else { return }
      if totalCount <= 0 {
        self.completeOnce([
          "cancelled": true,
          "pages": [],
          "engine": "visionkit"
        ])
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        let payload = self.persistScan(scan, totalCount: totalCount)
        DispatchQueue.main.async {
          self.completeOnce(payload)
        }
      }
    }
  }

  private func persistScan(_ scan: VNDocumentCameraScan, totalCount: Int) -> [String: Any] {
    guard let cacheRoot = resolveScanCacheRootUrl() else {
      return [
        "cancelled": false,
        "fallbackRequired": true,
        "pages": [],
        "engine": "visionkit"
      ]
    }
    let sessionDir = cacheRoot.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: sessionDir, withIntermediateDirectories: true)
    } catch {
      return [
        "cancelled": false,
        "fallbackRequired": true,
        "pages": [],
        "engine": "visionkit"
      ]
    }

    var pageEntries: [[String: Any]] = []
    var writtenPageUrls: [URL] = []

    // Stream one page at a time inside autoreleasepool so multi-page scans never
    // retain decoded UIImage arrays in memory and trigger iOS Jetsam OOM.
    for index in 0..<totalCount {
      autoreleasepool {
        let image = scan.imageOfPage(at: index)
        guard let jpegData = image.jpegData(compressionQuality: scanJpegQuality) else { return }
        let fileName = String(format: "page-%03d.jpg", index + 1)
        let fileUrl = sessionDir.appendingPathComponent(fileName)
        do {
          try jpegData.write(to: fileUrl, options: [.atomic])
          let pixelWidth = Int(round(image.size.width * image.scale))
          let pixelHeight = Int(round(image.size.height * image.scale))
          pageEntries.append([
            "uri": fileUrl.absoluteString,
            "width": max(0, pixelWidth),
            "height": max(0, pixelHeight),
            "name": fileName,
            "mimeType": "image/jpeg",
            "size": jpegData.count
          ])
          writtenPageUrls.append(fileUrl)
        } catch {
          try? FileManager.default.removeItem(at: fileUrl)
        }
      }
    }

    if pageEntries.isEmpty {
      try? FileManager.default.removeItem(at: sessionDir)
      return [
        "cancelled": false,
        "fallbackRequired": true,
        "pages": [],
        "engine": "visionkit"
      ]
    }

    var result: [String: Any] = [
      "cancelled": false,
      "pages": pageEntries,
      "engine": "visionkit"
    ]

    if outputFormat == "pdf" && !writtenPageUrls.isEmpty {
      let pdfUrl = sessionDir.appendingPathComponent("scan.pdf")
      let defaultBounds = CGRect(x: 0, y: 0, width: 612, height: 792)
      let renderer = UIGraphicsPDFRenderer(bounds: defaultBounds)
      do {
        try renderer.writePDF(to: pdfUrl) { context in
          for pageUrl in writtenPageUrls {
            autoreleasepool {
              guard let pageImage = UIImage(contentsOfFile: pageUrl.path) else { return }
              let pageSize = CGSize(
                width: max(1, pageImage.size.width),
                height: max(1, pageImage.size.height)
              )
              let pageBounds = CGRect(origin: .zero, size: pageSize)
              context.beginPage(withBounds: pageBounds, pageInfo: [:])
              pageImage.draw(in: pageBounds)
            }
          }
        }
        result["pdfUri"] = pdfUrl.absoluteString
      } catch {
        try? FileManager.default.removeItem(at: pdfUrl)
      }
    }

    return result
  }
}
#endif

public final class TideHandDocScannerModule: Module {
  #if canImport(VisionKit) && canImport(UIKit)
  private var activeDelegate: DocumentScannerDelegateProxy?
  #endif

  public func definition() -> ModuleDefinition {
    Name("TideHandDocScanner")

    OnDestroy {
      #if canImport(VisionKit) && canImport(UIKit)
      self.activeDelegate?.cancelOnDestroy()
      self.activeDelegate = nil
      #endif
    }

    Function("isSupported") { () -> Bool in
      #if canImport(VisionKit) && canImport(UIKit)
      return VNDocumentCameraViewController.isSupported
      #else
      return false
      #endif
    }

    AsyncFunction("scanDocument") { (options: [String: Any]?, promise: Promise) in
      #if canImport(VisionKit) && canImport(UIKit)
      guard VNDocumentCameraViewController.isSupported else {
        promise.resolve([
          "cancelled": false,
          "unsupported": true,
          "pages": [],
          "engine": "unsupported"
        ])
        return
      }
      guard self.activeDelegate == nil else {
        promise.reject("ERR_SCANNER_BUSY", "Document scanner is already open")
        return
      }
      guard let presenter = resolveTopViewController(), presenter.viewIfLoaded?.window != nil else {
        promise.resolve([
          "cancelled": false,
          "fallbackRequired": true,
          "pages": [],
          "engine": "visionkit"
        ])
        return
      }

      let rawMaxPages = (options?["maxPages"] as? NSNumber)?.intValue ?? 24
      let maxPages = max(1, min(50, rawMaxPages))
      let outputFormat = (options?["outputFormat"] as? String) == "pdf" ? "pdf" : "images"

      let scanner = VNDocumentCameraViewController()
      let proxy = DocumentScannerDelegateProxy(maxPages: maxPages, outputFormat: outputFormat) { [weak self] payload in
        self?.activeDelegate = nil
        promise.resolve(payload)
      }
      self.activeDelegate = proxy
      scanner.delegate = proxy
      presenter.present(scanner, animated: true) { [weak self, weak scanner, weak proxy] in
        guard let self, let scanner, let proxy else { return }
        if scanner.presentingViewController == nil && self.activeDelegate === proxy {
          self.activeDelegate = nil
          proxy.failPresentation()
        }
      }
      #else
      promise.resolve([
        "cancelled": false,
        "unsupported": true,
        "pages": [],
        "engine": "unsupported"
      ])
      #endif
    }.runOnQueue(.main)

    AsyncFunction("cleanupScanCache") { () -> Bool in
      guard let cacheRoot = resolveScanCacheRootUrl() else {
        return false
      }
      if FileManager.default.fileExists(atPath: cacheRoot.path) {
        try? FileManager.default.removeItem(at: cacheRoot)
      }
      return true
    }
  }
}
