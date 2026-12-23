import ExpoModulesCore
import Foundation
import Network
import Security

private let maxHttpResponseBytes = 256 * 1024
private let maxWebSocketMessageBytes = 4 * 1024 * 1024
private let allowedHttpMethods: Set<String> = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]

private final class ManagedSocket {
  let conn: NWConnection
  var hasOpened = false
  var closed = false
  var pinMismatch = false
  var connectTimeoutWork: DispatchWorkItem?

  init(conn: NWConnection) {
    self.conn = conn
  }
}

public final class TideHandPinnedTransportModule: Module {
  private let queue = DispatchQueue(label: "com.fiftysea.tidehand.pinned-transport", qos: .userInitiated)
  private var sockets: [String: ManagedSocket] = [:]

  public func definition() -> ModuleDefinition {
    Name("TideHandPinnedTransport")

    Events("onWsOpen", "onWsMessage", "onWsError", "onWsClose")

    OnDestroy {
      self.queue.async {
        for (_, entry) in self.sockets {
          entry.closed = true
          entry.connectTimeoutWork?.cancel()
          entry.connectTimeoutWork = nil
          entry.conn.stateUpdateHandler = nil
          entry.conn.viabilityUpdateHandler = nil
          entry.conn.cancel()
        }
        self.sockets.removeAll()
      }
    }

    AsyncFunction("pinnedFetch") { (req: [String: Any], promise: Promise) in
      self.handlePinnedFetch(req: req, promise: promise)
    }

    AsyncFunction("inspectPeerPin") { (urlString: String, timeoutMs: Int?, promise: Promise) in
      self.handleInspectPeerPin(urlString: urlString, timeoutMs: timeoutMs ?? 5000, promise: promise)
    }

    AsyncFunction("wsConnect") { (socketId: String, opts: [String: Any]) in
      try self.handleWsConnect(socketId: socketId, opts: opts)
    }

    AsyncFunction("wsSend") { (socketId: String, data: String) in
      self.handleWsSend(socketId: socketId, data: data)
    }

    AsyncFunction("wsClose") { (socketId: String, code: Int?, reason: String?) in
      self.handleWsClose(socketId: socketId, code: code ?? 1000, reason: reason ?? "")
    }
  }

  // MARK: - Zero-Credential Read-Only TOFU Pin Inspection

  private func handleInspectPeerPin(urlString: String, timeoutMs: Int, promise: Promise) {
    guard let url = URL(string: urlString),
          let scheme = url.scheme?.lowercased(),
          (scheme == "https" || scheme == "wss"),
          let host = url.host,
          let port = NWEndpoint.Port(rawValue: UInt16(url.port ?? 443)) else {
      promise.reject("INVALID_RELAY_URL", "Invalid HTTPS/WSS URL")
      return
    }

    var settled = false
    var capturedDigest: Data?

    let tlsOptions = NWProtocolTLS.Options()
    sec_protocol_options_set_min_tls_protocol_version(tlsOptions.securityProtocolOptions, .TLSv12)
    sec_protocol_options_set_verify_block(
      tlsOptions.securityProtocolOptions,
      { _, secTrustObj, completionHandler in
        let secTrust = sec_trust_copy_ref(secTrustObj).takeRetainedValue()
        capturedDigest = SpkiPinVerifier.extractLeafSpkiDigest(from: secTrust)
        // Always abort after capturing leaf SPKI so zero application bytes are ever sent.
        completionHandler(false)
      },
      queue
    )

    let params = NWParameters(tls: tlsOptions, tcp: NWProtocolTCP.Options())
    let conn = NWConnection(host: NWEndpoint.Host(host), port: port, using: params)

    let finish: (Result<[String: String], Error>) -> Void = { result in
      guard !settled else { return }
      settled = true
      conn.stateUpdateHandler = nil
      conn.cancel()
      switch result {
      case .success(let value):
        promise.resolve(value)
      case .failure(let err):
        promise.reject("RELAY_TLS_INSPECT_FAILED", err.localizedDescription)
      }
    }

    let timeoutWork = DispatchWorkItem {
      finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1001, userInfo: [NSLocalizedDescriptionKey: "Timeout"])))
    }
    queue.asyncAfter(deadline: .now() + .milliseconds(max(1000, min(timeoutMs, 15000))), execute: timeoutWork)

    conn.stateUpdateHandler = { state in
      switch state {
      case .failed(let err):
        timeoutWork.cancel()
        if let digest = capturedDigest {
          let pin = SpkiPinVerifier.encodeBase64Url(digest)
          let shortFp = SpkiPinVerifier.formatShortFingerprint(digest: digest)
          finish(.success(["spkiPin": pin, "shortFingerprint": shortFp]))
        } else {
          finish(.failure(err))
        }
      case .ready:
        timeoutWork.cancel()
        if let digest = capturedDigest {
          let pin = SpkiPinVerifier.encodeBase64Url(digest)
          let shortFp = SpkiPinVerifier.formatShortFingerprint(digest: digest)
          finish(.success(["spkiPin": pin, "shortFingerprint": shortFp]))
        } else {
          finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1202, userInfo: [NSLocalizedDescriptionKey: "Missing peer certificate"])))
        }
      default:
        break
      }
    }
    conn.start(queue: queue)
  }

  // MARK: - Bounded HTTP/1.1 Control-Plane Fetch over Pinned Network.framework TLS

  private static func containsControlOrSpace(_ value: String) -> Bool {
    for scalar in value.unicodeScalars {
      if scalar.value <= 0x20 || scalar.value == 0x7f {
        return true
      }
    }
    return false
  }

  private func handlePinnedFetch(req: [String: Any], promise: Promise) {
    guard let urlString = req["url"] as? String,
          let url = URL(string: urlString),
          url.scheme?.lowercased() == "https",
          let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
          let host = url.host,
          let spkiPin = req["spkiPin"] as? String,
          let port = NWEndpoint.Port(rawValue: UInt16(url.port ?? 443)) else {
      promise.reject("INVALID_INPUT", "Invalid pinnedFetch request parameters")
      return
    }

    let method = ((req["method"] as? String) ?? "GET").uppercased()
    guard allowedHttpMethods.contains(method) else {
      promise.reject("INVALID_INPUT", "Unsupported HTTP method")
      return
    }

    let rawEncodedPath = components.percentEncodedPath
    let encodedPath = rawEncodedPath.isEmpty ? "/" : rawEncodedPath
    let pathWithQuery = components.percentEncodedQuery.map { "\(encodedPath)?\($0)" } ?? encodedPath
    let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    let hostHeader = url.port.map { "\(formattedHost):\($0)" } ?? formattedHost

    guard !Self.containsControlOrSpace(pathWithQuery), !Self.containsControlOrSpace(hostHeader) else {
      promise.reject("INVALID_INPUT", "Invalid HTTP request target or host")
      return
    }

    var pinMismatch = false
    guard let tlsOptions = SpkiPinVerifier.makePinnedTlsOptions(
      spkiPin: spkiPin,
      verifyQueue: queue,
      onPinMismatch: { pinMismatch = true }
    ) else {
      promise.reject("INVALID_RELAY_PIN", "Invalid relay SPKI pin")
      return
    }

    let headers = (req["headers"] as? [String: String]) ?? [:]
    let bodyString = req["body"] as? String
    let timeoutMs = max(1000, min((req["timeoutMs"] as? Int) ?? 8000, 35000))
    let bodyData = bodyString?.data(using: .utf8) ?? Data()

    var requestText = "\(method) \(pathWithQuery) HTTP/1.1\r\n"
    requestText += "Host: \(hostHeader)\r\n"
    requestText += "Connection: close\r\n"
    requestText += "Accept-Encoding: identity\r\n"
    for (k, v) in headers {
      if k.contains("\r") || k.contains("\n") || v.contains("\r") || v.contains("\n") || k.isEmpty {
        continue
      }
      let lower = k.lowercased()
      if lower == "host" || lower == "connection" || lower == "content-length" || lower == "accept-encoding" {
        continue
      }
      requestText += "\(k): \(v)\r\n"
    }
    if !bodyData.isEmpty || method == "POST" || method == "PUT" || method == "PATCH" {
      requestText += "Content-Length: \(bodyData.count)\r\n"
    }
    requestText += "\r\n"

    var payload = Data(requestText.utf8)
    payload.append(bodyData)

    let params = NWParameters(tls: tlsOptions, tcp: NWProtocolTCP.Options())
    let conn = NWConnection(host: NWEndpoint.Host(host), port: port, using: params)
    var settled = false
    var received = Data()

    let timeoutWork = DispatchWorkItem {
      // Captured via closure below after finish is initialized.
    }
    _ = timeoutWork

    let finish: (Result<[String: Any], Error>) -> Void = { result in
      guard !settled else { return }
      settled = true
      conn.stateUpdateHandler = nil
      conn.cancel()
      switch result {
      case .success(let value):
        promise.resolve(value)
      case .failure(let err):
        if pinMismatch {
          promise.reject("RELAY_TLS_PIN_MISMATCH", "RELAY_TLS_PIN_MISMATCH")
        } else {
          promise.reject("PINNED_FETCH_FAILED", err.localizedDescription)
        }
      }
    }

    let timer = DispatchWorkItem {
      finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1001, userInfo: [NSLocalizedDescriptionKey: "RELAY_HTTP_TIMEOUT"])))
    }
    queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: timer)

    func parseHttpResponse(allowEofWithoutLength: Bool) -> [String: Any]? {
      let separator = Data("\r\n\r\n".utf8)
      guard let headerRange = received.range(of: separator) else { return nil }
      let headerData = received.subdata(in: 0..<headerRange.lowerBound)
      let rawBody = received.subdata(in: headerRange.upperBound..<received.count)
      guard let headerText = String(data: headerData, encoding: .utf8) else { return nil }
      let lines = headerText.components(separatedBy: "\r\n")
      guard let statusLine = lines.first else { return nil }
      let statusParts = statusLine.split(separator: " ", maxSplits: 2)
      let statusCode = statusParts.count >= 2 ? (Int(statusParts[1]) ?? 0) : 0
      guard statusCode >= 100 && statusCode <= 599 else { return nil }

      var respHeaders: [String: String] = [:]
      for line in lines.dropFirst() {
        if let colon = line.firstIndex(of: ":") {
          let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
          let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
          respHeaders[name] = value
        }
      }

      let decodedBodyData: Data
      if method == "HEAD" || statusCode == 204 || statusCode == 304 {
        decodedBodyData = Data()
      } else if let te = respHeaders["transfer-encoding"], te.lowercased().contains("chunked") {
        guard let decoded = Self.decodeChunkedBodyStrict(rawBody) else { return nil }
        decodedBodyData = decoded
      } else if let clStr = respHeaders["content-length"], let expectedLen = Int(clStr), expectedLen >= 0 {
        guard rawBody.count >= expectedLen else { return nil }
        decodedBodyData = rawBody.prefix(expectedLen)
      } else if allowEofWithoutLength {
        decodedBodyData = rawBody
      } else {
        return nil
      }

      let bodyText = String(data: decodedBodyData, encoding: .utf8) ?? ""
      return [
        "status": statusCode,
        "headers": respHeaders,
        "body": bodyText,
      ]
    }

    func receiveLoop() {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
        if let chunk = data, !chunk.isEmpty {
          received.append(chunk)
          if received.count > maxHttpResponseBytes {
            timer.cancel()
            finish(.failure(NSError(domain: "TideHandPinnedTransport", code: 413, userInfo: [NSLocalizedDescriptionKey: "RELAY_HTTP_RESPONSE_TOO_LARGE"])))
            return
          }
        }
        if let err = error {
          timer.cancel()
          // Only accept on error if a complete, framed HTTP response (Content-Length or chunked terminator) was already received.
          if let parsed = parseHttpResponse(allowEofWithoutLength: false) {
            finish(.success(parsed))
          } else {
            finish(.failure(err))
          }
          return
        }
        if isComplete {
          timer.cancel()
          if let parsed = parseHttpResponse(allowEofWithoutLength: true) {
            finish(.success(parsed))
          } else {
            finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1011, userInfo: [NSLocalizedDescriptionKey: "Malformed or truncated HTTP response"])))
          }
        } else {
          receiveLoop()
        }
      }
    }

    conn.stateUpdateHandler = { state in
      switch state {
      case .ready:
        conn.send(content: payload, completion: .contentProcessed { sendErr in
          if let err = sendErr {
            timer.cancel()
            finish(.failure(err))
          } else {
            receiveLoop()
          }
        })
      case .failed(let err):
        timer.cancel()
        finish(.failure(err))
      default:
        break
      }
    }
    conn.start(queue: queue)
  }

  /// Decodes HTTP/1.1 chunked transfer encoding strictly, returning `nil` if the terminating `0\r\n...\r\n` chunk has not arrived.
  private static func decodeChunkedBodyStrict(_ data: Data) -> Data? {
    var out = Data()
    var cursor = 0
    let crlf = Data("\r\n".utf8)
    while cursor < data.count {
      guard let lineEnd = data.range(of: crlf, in: cursor..<data.count) else { return nil }
      let sizeStr = String(data: data.subdata(in: cursor..<lineEnd.lowerBound), encoding: .ascii)?
        .split(separator: ";").first?
        .trimmingCharacters(in: .whitespaces) ?? ""
      guard let chunkSize = Int(sizeStr, radix: 16), chunkSize >= 0 else { return nil }
      cursor = lineEnd.upperBound
      if chunkSize == 0 {
        // Expect final CRLF (or trailer section ending in CRLFCRLF).
        if data.count >= cursor + 2 && data[cursor] == 0x0d && data[cursor + 1] == 0x0a {
          return out
        }
        if data.range(of: Data("\r\n\r\n".utf8), in: cursor..<data.count) != nil {
          return out
        }
        return nil
      }
      let chunkEnd = cursor + chunkSize
      guard chunkEnd + 2 <= data.count else { return nil }
      guard data[chunkEnd] == 0x0d && data[chunkEnd + 1] == 0x0a else { return nil }
      out.append(data.subdata(in: cursor..<chunkEnd))
      cursor = chunkEnd + 2
    }
    return nil
  }

  // MARK: - Pinned WebSocket over Apple Network.framework (NWProtocolTLS + NWProtocolWebSocket)

  private func closeManagedSocket(socketId: String, entry: ManagedSocket, code: Int, reason: String) {
    guard !entry.closed else { return }
    entry.closed = true
    entry.connectTimeoutWork?.cancel()
    entry.connectTimeoutWork = nil
    entry.conn.stateUpdateHandler = nil
    entry.conn.viabilityUpdateHandler = nil
    if let current = self.sockets[socketId], current === entry {
      self.sockets.removeValue(forKey: socketId)
    }
    entry.conn.cancel()
    self.sendEvent("onWsClose", ["socketId": socketId, "code": code, "reason": reason])
  }

  private func handleWsConnect(socketId: String, opts: [String: Any]) throws {
    guard let urlString = opts["url"] as? String,
          let url = URL(string: urlString),
          url.scheme?.lowercased() == "wss",
          let spkiPin = opts["spkiPin"] as? String else {
      throw NSError(domain: "TideHandPinnedTransport", code: -1, userInfo: [NSLocalizedDescriptionKey: "INVALID_WS_PIN_OPTIONS"])
    }

    let timeoutMs = max(1000, min((opts["timeoutMs"] as? Int) ?? 12000, 30000))
    var entryRef: ManagedSocket?

    guard let tlsOptions = SpkiPinVerifier.makePinnedTlsOptions(
      spkiPin: spkiPin,
      verifyQueue: queue,
      onPinMismatch: { entryRef?.pinMismatch = true }
    ) else {
      throw NSError(domain: "TideHandPinnedTransport", code: -1, userInfo: [NSLocalizedDescriptionKey: "INVALID_RELAY_PIN"])
    }

    let wsOptions = NWProtocolWebSocket.Options()
    wsOptions.autoReplyPing = true
    wsOptions.maximumMessageSize = maxWebSocketMessageBytes

    let params = NWParameters(tls: tlsOptions, tcp: NWProtocolTCP.Options())
    params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)

    let conn = NWConnection(to: .url(url), using: params)
    let entry = ManagedSocket(conn: conn)
    entryRef = entry

    let emitClose: (Int, String) -> Void = { [weak self] code, reason in
      self?.closeManagedSocket(socketId: socketId, entry: entry, code: code, reason: reason)
    }

    func formatWsFailureMessage(_ err: NWError) -> String {
      if entry.pinMismatch {
        return "RELAY_TLS_PIN_MISMATCH"
      }
      if let meta = conn.metadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata,
         let response = meta.additionalServerHeaders?.first(where: { $0.0.lowercased() == ":status" })?.1 {
        return "HTTP \(response): \(err.localizedDescription)"
      }
      return err.localizedDescription
    }

    func receiveMessage() {
      conn.receiveMessage { [weak self] content, context, _, error in
        guard !entry.closed else { return }
        if let err = error {
          let msg = formatWsFailureMessage(err)
          self?.sendEvent("onWsError", ["socketId": socketId, "message": msg])
          emitClose(1006, msg)
          return
        }
        if let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
          switch meta.opcode {
          case .text:
            if let data = content, let text = String(data: data, encoding: .utf8) {
              self?.sendEvent("onWsMessage", ["socketId": socketId, "data": text])
            }
          case .binary:
            if let data = content, let text = String(data: data, encoding: .utf8) {
              self?.sendEvent("onWsMessage", ["socketId": socketId, "data": text])
            }
          case .close:
            let closeCode = Self.mapCloseCode(meta.closeCode)
            let reasonText = content.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            emitClose(closeCode, reasonText)
            return
          default:
            break
          }
        }
        if !entry.closed {
          receiveMessage()
        }
      }
    }

    let connectTimeout = DispatchWorkItem { [weak self] in
      guard !entry.closed, !entry.hasOpened else { return }
      self?.sendEvent("onWsError", ["socketId": socketId, "message": "RELAY_WS_CONNECT_TIMEOUT"])
      emitClose(1006, "RELAY_WS_CONNECT_TIMEOUT")
    }
    entry.connectTimeoutWork = connectTimeout

    conn.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        entry.hasOpened = true
        entry.connectTimeoutWork?.cancel()
        entry.connectTimeoutWork = nil
        self?.sendEvent("onWsOpen", ["socketId": socketId])
        receiveMessage()
      case .failed(let err):
        let msg = formatWsFailureMessage(err)
        self?.sendEvent("onWsError", ["socketId": socketId, "message": msg])
        emitClose(1006, msg)
      case .cancelled:
        emitClose(1000, "")
      default:
        break
      }
    }

    conn.viabilityUpdateHandler = { isViable in
      // Only tear down an already-established socket; Network.framework may report non-viable transiently while preparing.
      if entry.hasOpened && !isViable && !entry.closed {
        emitClose(1006, "network_unviable")
      }
    }

    queue.async {
      if let prev = self.sockets.removeValue(forKey: socketId) {
        prev.closed = true
        prev.connectTimeoutWork?.cancel()
        prev.connectTimeoutWork = nil
        prev.conn.stateUpdateHandler = nil
        prev.conn.viabilityUpdateHandler = nil
        prev.conn.cancel()
      }
      self.sockets[socketId] = entry
      conn.start(queue: self.queue)
      self.queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: connectTimeout)
    }
  }

  private func handleWsSend(socketId: String, data: String) {
    queue.async {
      guard let entry = self.sockets[socketId], entry.hasOpened, !entry.closed else { return }
      let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
      let context = NWConnection.ContentContext(identifier: "text", metadata: [metadata])
      entry.conn.send(
        content: Data(data.utf8),
        contentContext: context,
        isComplete: true,
        completion: .contentProcessed { [weak self] error in
          guard let self = self, let err = error, !entry.closed else { return }
          let msg = err.localizedDescription
          self.sendEvent("onWsError", ["socketId": socketId, "message": msg])
          self.closeManagedSocket(socketId: socketId, entry: entry, code: 1006, reason: msg)
        }
      )
    }
  }

  private func handleWsClose(socketId: String, code: Int, reason: String) {
    queue.async {
      guard let entry = self.sockets.removeValue(forKey: socketId) else { return }
      entry.connectTimeoutWork?.cancel()
      entry.connectTimeoutWork = nil

      // If still connecting, cancel immediately instead of waiting on an unready send completion.
      guard entry.hasOpened, !entry.closed else {
        entry.closed = true
        entry.conn.stateUpdateHandler = nil
        entry.conn.viabilityUpdateHandler = nil
        entry.conn.cancel()
        return
      }

      entry.closed = true
      entry.conn.stateUpdateHandler = nil
      entry.conn.viabilityUpdateHandler = nil
      let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
      metadata.closeCode = Self.toNwCloseCode(code)
      let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
      var cancelled = false
      let cancelOnce = {
        guard !cancelled else { return }
        cancelled = true
        entry.conn.cancel()
      }
      entry.conn.send(content: Data(reason.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { _ in
        cancelOnce()
      })
      self.queue.asyncAfter(deadline: .now() + .seconds(1)) {
        cancelOnce()
      }
    }
  }

  private static func toNwCloseCode(_ code: Int) -> NWProtocolWebSocket.CloseCode {
    if code >= 4000 && code <= 4999 {
      return .privateCode(UInt16(code))
    }
    if code >= 3000 && code <= 3999 {
      return .applicationCode(UInt16(code))
    }
    if let defined = NWProtocolWebSocket.CloseCode.Defined(rawValue: UInt16(clamping: code)) {
      return .protocolCode(defined)
    }
    return .protocolCode(.normalClosure)
  }

  private static func mapCloseCode(_ code: NWProtocolWebSocket.CloseCode) -> Int {
    switch code {
    case .protocolCode(let defined):
      return Int(defined.rawValue)
    case .applicationCode(let raw):
      return Int(raw)
    case .privateCode(let raw):
      return Int(raw)
    @unknown default:
      return 1000
    }
  }
}
