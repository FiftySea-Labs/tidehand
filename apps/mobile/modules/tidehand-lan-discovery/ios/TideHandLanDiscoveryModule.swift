import Darwin
import ExpoModulesCore
import Foundation

private let kServiceType = "_tidehand._tcp."
private let kServiceDomain = "local."
private let kMaxTrackedPeers = 128
private let kMaxTxtBytes = 2048
private let kMaxTxtKeys = 8
private let kMaxTxtValueBytes = 200
private let kResolveTimeoutSec: TimeInterval = 3.0

private final class LanDiscoveryBrowserDelegate: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
  private var browser: NetServiceBrowser?
  private var trackedServices: [String: NetService] = [:]
  private var discovering = false
  private let onResolved: ([String: Any]) -> Void
  private let onLost: ([String: Any]) -> Void

  init(
    onResolved: @escaping ([String: Any]) -> Void,
    onLost: @escaping ([String: Any]) -> Void
  ) {
    self.onResolved = onResolved
    self.onLost = onLost
    super.init()
  }

  func start() -> Bool {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in
        self?.startInternal()
      }
      return true
    }
    startInternal()
    return true
  }

  private func startInternal() {
    guard !discovering else { return }
    stopInternal()
    let nextBrowser = NetServiceBrowser()
    nextBrowser.delegate = self
    browser = nextBrowser
    discovering = true
    nextBrowser.searchForServices(ofType: kServiceType, inDomain: kServiceDomain)
  }

  func stop() -> Bool {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in
        self?.stopInternal()
      }
      return true
    }
    stopInternal()
    return true
  }

  private func stopInternal() {
    discovering = false
    browser?.stop()
    browser?.delegate = nil
    browser = nil
    for service in trackedServices.values {
      service.stop()
      service.delegate = nil
    }
    trackedServices.removeAll()
  }

  // MARK: - NetServiceBrowserDelegate

  func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
    guard discovering else { return }
    let key = service.name
    if trackedServices[key] == nil && trackedServices.count >= kMaxTrackedPeers {
      return
    }
    if let existing = trackedServices[key] {
      existing.stop()
      existing.delegate = nil
    }
    trackedServices[key] = service
    service.delegate = self
    service.resolve(withTimeout: kResolveTimeoutSec)
  }

  func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
    let key = service.name
    if let removed = trackedServices.removeValue(forKey: key) {
      removed.stop()
      removed.delegate = nil
    }
    onLost(["instanceName": key])
  }

  func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
    discovering = false
  }

  func netServiceBrowserDidStopSearch(_ browser: NetServiceBrowser) {
    discovering = false
  }

  // MARK: - NetServiceDelegate

  func netServiceDidResolveAddress(_ sender: NetService) {
    guard discovering else { return }
    let port = sender.port
    guard port >= 1 && port <= 65535 else { return }
    let addresses = extractIpv4Addresses(from: sender.addresses ?? [])
    guard !addresses.isEmpty else { return }
    let txt = parseBoundedTxt(sender.txtRecordData())
    onResolved([
      "instanceName": sender.name,
      "host": sender.hostName ?? "",
      "addresses": addresses,
      "port": port,
      "txt": txt,
    ])
  }

  func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
    // Evict unresolved peers so invalid advertisements cannot exhaust kMaxTrackedPeers.
    if trackedServices[sender.name] === sender {
      trackedServices.removeValue(forKey: sender.name)
    }
    sender.stop()
    sender.delegate = nil
  }

  private func extractIpv4Addresses(from rawAddresses: [Data]) -> [String] {
    var result: [String] = []
    var seen: Set<String> = []
    for data in rawAddresses {
      guard data.count >= MemoryLayout<sockaddr>.size else { continue }
      let ip: String? = data.withUnsafeBytes { rawBuffer in
        guard let base = rawBuffer.baseAddress else { return nil }
        let addrPtr = base.assumingMemoryBound(to: sockaddr.self)
        guard addrPtr.pointee.sa_family == sa_family_t(AF_INET) else { return nil }
        var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        let rc = getnameinfo(
          addrPtr,
          socklen_t(data.count),
          &hostBuf,
          socklen_t(hostBuf.count),
          nil,
          0,
          NI_NUMERICHOST
        )
        guard rc == 0 else { return nil }
        return String(cString: hostBuf)
      }
      if let ip = ip, !ip.isEmpty, seen.insert(ip).inserted {
        result.append(ip)
      }
    }
    return result
  }

  private func parseBoundedTxt(_ data: Data?) -> [String: String] {
    guard let data = data, !data.isEmpty, data.count <= kMaxTxtBytes else {
      return [:]
    }
    let rawDict = NetService.dictionary(fromTXTRecord: data)
    var out: [String: String] = [:]
    for (rawKey, rawVal) in rawDict {
      if out.count >= kMaxTxtKeys { break }
      let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !key.isEmpty, key.utf8.count <= 64, rawVal.count <= kMaxTxtValueBytes else { continue }
      if let value = String(data: rawVal, encoding: .utf8) {
        out[key] = value
      }
    }
    return out
  }
}

public final class TideHandLanDiscoveryModule: Module {
  private var browserDelegate: LanDiscoveryBrowserDelegate?

  private func getOrCreateDelegate() -> LanDiscoveryBrowserDelegate {
    if let existing = browserDelegate {
      return existing
    }
    let created = LanDiscoveryBrowserDelegate(
      onResolved: { [weak self] payload in
        DispatchQueue.main.async {
          self?.sendEvent("onServiceResolved", payload)
        }
      },
      onLost: { [weak self] payload in
        DispatchQueue.main.async {
          self?.sendEvent("onServiceLost", payload)
        }
      }
    )
    browserDelegate = created
    return created
  }

  public func definition() -> ModuleDefinition {
    Name("TideHandLanDiscovery")

    Events("onServiceResolved", "onServiceLost")

    Function("isAvailable") { () -> Bool in
      return true
    }

    Function("startDiscovery") { () -> Bool in
      return self.getOrCreateDelegate().start()
    }

    Function("stopDiscovery") { () -> Bool in
      return self.browserDelegate?.stop() ?? true
    }

    OnDestroy {
      _ = self.browserDelegate?.stop()
      self.browserDelegate = nil
    }
  }
}
