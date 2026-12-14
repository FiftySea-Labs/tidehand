import ExpoModulesCore
import UIKit
import WebKit

/// Native iOS HTML-to-PNG snapshot module for conversation long-image sharing.
///
/// Renders zero-script offline HTML inside a transient low-alpha (`0.01`) window
/// backed by a `.nonPersistent()` `WKWebView`, captures tiled bands via
/// `WKWebView.takeSnapshot(with:)`, stitches them, releases the WebView immediately,
/// and encodes PNG base64 on a background queue.
public final class TideHandShareSnapshotModule: Module {
  private var activeRenderer: ShareHtmlSnapshotRenderer?

  public func definition() -> ModuleDefinition {
    Name("TideHandShareSnapshot")

    AsyncFunction("renderHtmlToPng") { [weak self] (html: String, width: Double, scale: Double, promise: Promise) in
      guard let self else {
        promise.reject("ERR_SHARE_MODULE_RELEASED", "Share snapshot module was released.")
        return
      }
      // Supersede any previous in-flight render to keep peak memory bounded to one WebView.
      self.activeRenderer?.cancel(code: "SHARE_EXPORT_SUPERSEDED", message: "Superseded by a newer share export.")
      self.activeRenderer = nil

      let renderer = ShareHtmlSnapshotRenderer(
        html: html,
        logicalWidth: width,
        requestedScale: scale
      )
      self.activeRenderer = renderer
      renderer.start { [weak self, weak renderer] result in
        if let self, let renderer, self.activeRenderer === renderer {
          self.activeRenderer = nil
        }
        switch result {
        case .success(let payload):
          promise.resolve(payload)
        case .failure(let err):
          promise.reject(err.code, err.message)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("cancel") { [weak self] () in
      self?.activeRenderer?.cancel(code: "SHARE_EXPORT_CANCELLED", message: "Share export cancelled.")
      self?.activeRenderer = nil
    }.runOnQueue(.main)
  }
}

private struct ShareSnapshotError: Error {
  let code: String
  let message: String
}

private final class ShareHtmlSnapshotRenderer: NSObject, WKNavigationDelegate {
  private static let maxHtmlUtf8Bytes = 16 * 1024 * 1024
  private static let maxSourcePixels: Double = 12_000_000
  private static let maxOutputPixels: Double = 12_000_000
  private static let tileViewportHeight: CGFloat = 760
  private static let timeoutSeconds: TimeInterval = 25.0
  private static let localBaseUrl = URL(string: "https://tidehand-share.local/")!

  private let html: String
  private let logicalWidth: CGFloat
  private let requestedScale: CGFloat

  private var completion: ((Result<[String: Any], ShareSnapshotError>) -> Void)?
  private var settled = false
  private var hostWindow: UIWindow?
  private var webView: WKWebView?
  private var timeoutTimer: Timer?

  init(html: String, logicalWidth: Double, requestedScale: Double) {
    self.html = html
    let clampedW = max(320.0, min(720.0, ceil(logicalWidth.isFinite ? logicalWidth : 390.0)))
    let clampedScale = max(1.0, min(3.0, requestedScale.isFinite ? requestedScale : 2.0))
    self.logicalWidth = CGFloat(clampedW)
    self.requestedScale = CGFloat(clampedScale)
    super.init()
  }

  func start(completion: @escaping (Result<[String: Any], ShareSnapshotError>) -> Void) {
    self.completion = completion

    guard !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      finish(.failure(ShareSnapshotError(code: "ERR_SHARE_EMPTY_HTML", message: "Share HTML is empty.")))
      return
    }
    guard html.utf8.count <= Self.maxHtmlUtf8Bytes else {
      finish(.failure(ShareSnapshotError(code: "SHARE_CONTENT_TOO_LARGE", message: "Share HTML exceeds size limit.")))
      return
    }
    guard let windowScene = Self.findActiveWindowScene() else {
      finish(.failure(ShareSnapshotError(code: "ERR_SHARE_NO_WINDOW_SCENE", message: "No active UIWindowScene.")))
      return
    }

    let bounds = CGRect(x: 0, y: 0, width: logicalWidth, height: Self.tileViewportHeight)
    let window = UIWindow(windowScene: windowScene)
    window.frame = bounds
    window.windowLevel = .normal - 1
    window.alpha = 0.01
    window.isUserInteractionEnabled = false
    window.backgroundColor = .clear

    let rootVC = UIViewController()
    rootVC.view.backgroundColor = .clear
    rootVC.view.frame = bounds
    window.rootViewController = rootVC
    window.isHidden = false

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = true

    let wv = WKWebView(frame: bounds, configuration: config)
    wv.navigationDelegate = self
    wv.isOpaque = false
    wv.backgroundColor = .clear
    wv.scrollView.backgroundColor = .clear
    wv.scrollView.contentInsetAdjustmentBehavior = .never
    wv.scrollView.bounces = false
    wv.scrollView.showsVerticalScrollIndicator = false
    wv.scrollView.showsHorizontalScrollIndicator = false
    rootVC.view.addSubview(wv)

    self.hostWindow = window
    self.webView = wv

    timeoutTimer = Timer.scheduledTimer(withTimeInterval: Self.timeoutSeconds, repeats: false) { [weak self] _ in
      self?.finish(.failure(ShareSnapshotError(code: "SHARE_EXPORT_TIMEOUT", message: "Native share snapshot timed out.")))
    }

    wv.loadHTMLString(html, baseURL: Self.localBaseUrl)
  }

  func cancel(code: String, message: String) {
    finish(.failure(ShareSnapshotError(code: code, message: message)))
  }

  // MARK: - WKNavigationDelegate

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if navigationAction.navigationType == .other,
       navigationAction.targetFrame?.isMainFrame == true,
       let url = navigationAction.request.url {
      let scheme = url.scheme?.lowercased() ?? ""
      if url.absoluteString == "about:blank" || (scheme == "https" && url.host == "tidehand-share.local") {
        decisionHandler(.allow)
        return
      }
    }
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard !settled else { return }
    measureStage(in: webView)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    finish(.failure(ShareSnapshotError(code: "ERR_SHARE_LOAD_FAILED", message: error.localizedDescription)))
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    finish(.failure(ShareSnapshotError(code: "ERR_SHARE_LOAD_FAILED", message: error.localizedDescription)))
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    finish(.failure(ShareSnapshotError(code: "ERR_SHARE_WEBVIEW_TERMINATED", message: "WebKit content process terminated.")))
  }

  // MARK: - Measurement & Tiled Capture

  private func measureStage(in webView: WKWebView) {
    let measureBody = """
      const stage = document.getElementById('th-share-stage') || document.body;
      if (!stage) return { error: 'stage-not-found' };
      const allImgs = Array.from(stage.querySelectorAll('img'));
      for (const img of allImgs) {
        const src = img.getAttribute('src') || '';
        if (!src.startsWith('data:')) {
          img.replaceWith(document.createTextNode(img.getAttribute('alt') || ''));
        }
      }
      const docImgs = Array.from(document.images || []);
      await Promise.all(docImgs.map((img) => {
        const ready = img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              const done = () => resolve();
              img.addEventListener('load', done, { once: true });
              img.addEventListener('error', done, { once: true });
              setTimeout(done, 2500);
            });
        return ready.then(() => (img.decode ? img.decode().catch(() => {}) : undefined));
      }));
      if (document.fonts && document.fonts.ready) {
        await Promise.race([
          Promise.resolve(document.fonts.ready).catch(() => {}),
          new Promise((r) => setTimeout(r, 2000))
        ]);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
      const rect = stage.getBoundingClientRect();
      return {
        width: Math.max(stage.scrollWidth || 0, Math.ceil(rect.width || 0), 320),
        height: Math.max(stage.scrollHeight || 0, Math.ceil(rect.height || 0), 120),
        background: stage.getAttribute('data-bg') || '#ffffff'
      };
    """

    webView.callAsyncJavaScript(measureBody, arguments: [:], in: nil, in: .defaultClient) { [weak self] result in
      guard let self, !self.settled else { return }
      switch result {
      case .failure(let err):
        self.finish(.failure(ShareSnapshotError(code: "ERR_SHARE_MEASURE_FAILED", message: err.localizedDescription)))
      case .success(let value):
        guard let dict = value as? [String: Any] else {
          self.finish(.failure(ShareSnapshotError(code: "ERR_SHARE_MEASURE_FAILED", message: "Invalid stage metrics.")))
          return
        }
        if let errCode = dict["error"] as? String {
          self.finish(.failure(ShareSnapshotError(code: errCode, message: "Stage element missing.")))
          return
        }
        let rawW = (dict["width"] as? NSNumber)?.doubleValue ?? Double(self.logicalWidth)
        let rawH = (dict["height"] as? NSNumber)?.doubleValue ?? 120.0
        let bgHex = (dict["background"] as? String) ?? "#ffffff"
        let stageW = max(320.0, min(720.0, ceil(rawW)))
        let stageH = max(120.0, ceil(rawH))
        let sourcePixels = stageW * stageH
        if sourcePixels > Self.maxSourcePixels {
          self.finish(.failure(ShareSnapshotError(code: "SHARE_CONTENT_TOO_LARGE", message: "Selected messages exceed maximum export size.")))
          return
        }
        let maxScale = sqrt(Self.maxOutputPixels / max(1.0, sourcePixels))
        let effectiveScale = min(Double(self.requestedScale), maxScale)
        let outW = max(1, Int(ceil(stageW * effectiveScale)))
        let outH = max(1, Int(ceil(stageH * effectiveScale)))
        let viewportH = min(CGFloat(stageH), Self.tileViewportHeight)

        let nextBounds = CGRect(x: 0, y: 0, width: CGFloat(stageW), height: viewportH)
        self.hostWindow?.frame = nextBounds
        self.hostWindow?.rootViewController?.view.frame = nextBounds
        webView.frame = nextBounds

        self.captureTiles(
          webView: webView,
          stageW: CGFloat(stageW),
          stageH: CGFloat(stageH),
          viewportH: viewportH,
          effectiveScale: CGFloat(effectiveScale),
          outW: outW,
          outH: outH,
          backgroundColor: Self.parseColor(hex: bgHex),
          offsetY: 0,
          slices: []
        )
      }
    }
  }

  private func captureTiles(
    webView: WKWebView,
    stageW: CGFloat,
    stageH: CGFloat,
    viewportH: CGFloat,
    effectiveScale: CGFloat,
    outW: Int,
    outH: Int,
    backgroundColor: UIColor,
    offsetY: CGFloat,
    slices: [(y: CGFloat, height: CGFloat, image: UIImage)]
  ) {
    guard !settled else { return }

    if offsetY >= stageH {
      stitchAndEncode(
        slices: slices,
        effectiveScale: effectiveScale,
        outW: outW,
        outH: outH,
        backgroundColor: backgroundColor
      )
      return
    }

    let tileH = min(viewportH, stageH - offsetY)
    let maxScrollY = max(0, stageH - viewportH)
    let targetScrollY = min(offsetY, maxScrollY)
    let rectYInViewport = offsetY - targetScrollY

    webView.scrollView.setContentOffset(CGPoint(x: 0, y: targetScrollY), animated: false)

    let settleScript = "await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 25)))); return true;"
    webView.callAsyncJavaScript(settleScript, arguments: [:], in: nil, in: .defaultClient) { [weak self] settleResult in
      guard let self, !self.settled else { return }
      if case .failure(let err) = settleResult {
        self.finish(.failure(ShareSnapshotError(code: "ERR_SHARE_SETTLE_FAILED", message: err.localizedDescription)))
        return
      }
      let snapConfig = WKSnapshotConfiguration()
      snapConfig.rect = CGRect(x: 0, y: rectYInViewport, width: stageW, height: tileH)
      snapConfig.snapshotWidth = NSNumber(value: Double(stageW))
      snapConfig.afterScreenUpdates = true

      webView.takeSnapshot(with: snapConfig) { [weak self] image, error in
        guard let self, !self.settled else { return }
        if let error {
          self.finish(.failure(ShareSnapshotError(code: "ERR_SHARE_SNAPSHOT_FAILED", message: error.localizedDescription)))
          return
        }
        guard let image else {
          self.finish(.failure(ShareSnapshotError(code: "ERR_SHARE_SNAPSHOT_EMPTY", message: "WKWebView snapshot returned nil.")))
          return
        }
        var nextSlices = slices
        nextSlices.append((y: offsetY, height: tileH, image: image))
        self.captureTiles(
          webView: webView,
          stageW: stageW,
          stageH: stageH,
          viewportH: viewportH,
          effectiveScale: effectiveScale,
          outW: outW,
          outH: outH,
          backgroundColor: backgroundColor,
          offsetY: offsetY + tileH,
          slices: nextSlices
        )
      }
    }
  }

  private func stitchAndEncode(
    slices: [(y: CGFloat, height: CGFloat, image: UIImage)],
    effectiveScale: CGFloat,
    outW: Int,
    outH: Int,
    backgroundColor: UIColor
  ) {
    // Release WebView & transient window before PNG encoding to keep peak RSS low.
    teardownWebViewResources()

    let stitched: UIImage = autoreleasepool {
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1.0
      format.opaque = true
      let renderer = UIGraphicsImageRenderer(size: CGSize(width: outW, height: outH), format: format)
      return renderer.image { ctx in
        backgroundColor.setFill()
        ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))
        for slice in slices {
          let destY = floor(slice.y * effectiveScale)
          let destBottom = min(CGFloat(outH), ceil((slice.y + slice.height) * effectiveScale))
          let destH = max(1, destBottom - destY)
          slice.image.draw(in: CGRect(x: 0, y: destY, width: CGFloat(outW), height: destH))
        }
      }
    }

    // Offload blank-frame validation, PNG compression, and base64 encoding off the main thread.
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let outcome: Result<[String: Any], ShareSnapshotError> = autoreleasepool {
        guard let cgImage = stitched.cgImage, Self.hasVisibleVariation(cgImage: cgImage) else {
          return .failure(ShareSnapshotError(code: "ERR_SHARE_BLANK_CAPTURE", message: "Snapshot appeared blank."))
        }
        guard let pngData = stitched.pngData(), !pngData.isEmpty else {
          return .failure(ShareSnapshotError(code: "ERR_SHARE_ENCODE_FAILED", message: "Failed to encode PNG."))
        }
        return .success([
          "base64": pngData.base64EncodedString(),
          "width": outW,
          "height": outH
        ])
      }
      DispatchQueue.main.async { [weak self] in
        self?.finish(outcome)
      }
    }
  }

  private func teardownWebViewResources() {
    webView?.navigationDelegate = nil
    webView?.stopLoading()
    webView?.removeFromSuperview()
    webView = nil

    hostWindow?.isHidden = true
    hostWindow?.rootViewController = nil
    hostWindow = nil
  }

  private func finish(_ result: Result<[String: Any], ShareSnapshotError>) {
    guard !settled else { return }
    settled = true

    timeoutTimer?.invalidate()
    timeoutTimer = nil
    teardownWebViewResources()

    let cb = completion
    completion = nil
    cb?(result)
  }

  private static func findActiveWindowScene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    if let active = scenes.first(where: { $0.activationState == .foregroundActive }) {
      return active
    }
    if let inactive = scenes.first(where: { $0.activationState == .foregroundInactive }) {
      return inactive
    }
    return scenes.first
  }

  private static func parseColor(hex: String) -> UIColor {
    let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
    var value: UInt64 = 0
    guard Scanner(string: trimmed).scanHexInt64(&value) else { return .white }
    if trimmed.count == 6 {
      let r = CGFloat((value & 0xFF0000) >> 16) / 255.0
      let g = CGFloat((value & 0x00FF00) >> 8) / 255.0
      let b = CGFloat(value & 0x0000FF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }
    return .white
  }

  private static func hasVisibleVariation(cgImage: CGImage) -> Bool {
    let sampleW = 48
    let sampleH = 48
    var buffer = [UInt8](repeating: 0, count: sampleW * sampleH * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
      data: &buffer,
      width: sampleW,
      height: sampleH,
      bitsPerComponent: 8,
      bytesPerRow: sampleW * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      return true
    }
    ctx.interpolationQuality = .low
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))

    let refR = Int(buffer[0])
    let refG = Int(buffer[1])
    let refB = Int(buffer[2])
    for i in stride(from: 4, to: buffer.count, by: 4) {
      if abs(Int(buffer[i]) - refR) > 3 ||
         abs(Int(buffer[i + 1]) - refG) > 3 ||
         abs(Int(buffer[i + 2]) - refB) > 3 {
        return true
      }
    }
    return false
  }
}
