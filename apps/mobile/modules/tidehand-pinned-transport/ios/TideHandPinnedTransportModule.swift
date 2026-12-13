import ExpoModulesCore
import Foundation
import Network
import Security

private let maxHttpResponseBytes = 256 * 1024
private let maxWebSocketMessageBytes = 4 * 1024 * 1024

public final class TideHandPinnedTransportModule: Module {
  private let queue = DispatchQueue(label: "com.fiftysea.tidehand.pinned-transport", qos: .userInitiated)
  private var sockets: [String: NWConnection] = [:]

  public func definition() -> ModuleDefinition {
    Name("TideHandPinnedTransport")

    Events("onWsOpen", "onWsMessage", "onWsError", "onWsClose")

    OnDestroy {
      self.queue.async {
        for (_, conn) in self.sockets {
          conn.cancel()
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
          (url.scheme == "https" || url.scheme == "wss"),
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
      conn.cancel()
      switch result {
      case .success(let value):
        promise.resolve(value)
      case .failure(let err):
        promise.reject("RELAY_TLS_INSPECT_FAILED", err.localizedDescription)
      }
    }

    queue.asyncAfter(deadline: .now() + .milliseconds(max(1000, min(timeoutMs, 15000)))) {
      finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1001, userInfo: [NSLocalizedDescriptionKey: "Timeout"])))
    }

    conn.stateUpdateHandler = { state in
      switch state {
      case .failed(let err):
        if let digest = capturedDigest {
          let pin = SpkiPinVerifier.encodeBase64Url(digest)
          let shortFp = SpkiPinVerifier.formatShortFingerprint(digest: digest)
          finish(.success(["spkiPin": pin, "shortFingerprint": shortFp]))
        } else {
          finish(.failure(err))
        }
      case .ready:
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

  private func handlePinnedFetch(req: [String: Any], promise: Promise) {
    guard let urlString = req["url"] as? String,
          let url = URL(string: urlString),
          url.scheme == "https",
          let host = url.host,
          let spkiPin = req["spkiPin"] as? String,
          let tlsOptions = SpkiPinVerifier.makePinnedTlsOptions(spkiPin: spkiPin, verifyQueue: queue),
          let port = NWEndpoint.Port(rawValue: UInt16(url.port ?? 443)) else {
      promise.reject("INVALID_INPUT", "Invalid pinnedFetch request parameters")
      return
    }

    let method = ((req["method"] as? String) ?? "GET").uppercased()
    let headers = (req["headers"] as? [String: String]) ?? [:]
    let bodyString = req["body"] as? String
    let timeoutMs = max(1000, min((req["timeoutMs"] as? Int) ?? 8000, 35000))

    let pathWithQuery = url.path.isEmpty ? "/" : url.path + (url.query.map { "?\($0)" } ?? "")
    let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    let hostHeader = url.port.map { "\(formattedHost):\($0)" } ?? formattedHost
    let bodyData = bodyString?.data(using: .utf8) ?? Data()

    var requestText = "\(method) \(pathWithQuery) HTTP/1.1\r\n"
    requestText += "Host: \(hostHeader)\r\n"
    requestText += "Connection: close\r\n"
    requestText += "Accept-Encoding: identity\r\n"
    for (k, v) in headers {
      if k.contains("\r") || k.contains("\n") || v.contains("\r") || v.contains("\n") {
        continue
      }
      let lower = k.lowercased()
      if lower == "host" || lower == "connection" || lower == "content-length" || lower == "accept-encoding" {
        continue
      }
      requestText += "\(k): \(v)\r\n"
    }
    if !bodyData.isEmpty || method == "POST" || method == "PUT" {
      requestText += "Content-Length: \(bodyData.count)\r\n"
    }
    requestText += "\r\n"

    var payload = Data(requestText.utf8)
    payload.append(bodyData)

    let params = NWParameters(tls: tlsOptions, tcp: NWProtocolTCP.Options())
    let conn = NWConnection(host: NWEndpoint.Host(host), port: port, using: params)
    var settled = false
    var received = Data()

    let finish: (Result<[String: Any], Error>) -> Void = { result in
      guard !settled else { return }
      settled = true
      conn.cancel()
      switch result {
      case .success(let value):
        promise.resolve(value)
      case .failure(let err):
        promise.reject("PINNED_FETCH_FAILED", err.localizedDescription)
      }
    }

    queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) {
      finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1001, userInfo: [NSLocalizedDescriptionKey: "RELAY_HTTP_TIMEOUT"])))
    }

    func receiveLoop() {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
        if let chunk = data, !chunk.isEmpty {
          received.append(chunk)
          if received.count > maxHttpResponseBytes {
            finish(.failure(NSError(domain: "TideHandPinnedTransport", code: 413, userInfo: [NSLocalizedDescriptionKey: "RELAY_HTTP_RESPONSE_TOO_LARGE"])))
            return
          }
        }
        if let err = error {
          if received.isEmpty {
            finish(.failure(err))
          } else {
            parseAndResolve()
          }
          return
        }
        if isComplete {
          parseAndResolve()
        } else {
          receiveLoop()
        }
      }
    }

    func parseAndResolve() {
      let separator = Data("\r\n\r\n".utf8)
      guard let headerRange = received.range(of: separator) else {
        finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1011, userInfo: [NSLocalizedDescriptionKey: "Malformed HTTP response"])))
        return
      }
      let headerData = received.subdata(in: 0..<headerRange.lowerBound)
      let rawBody = received.subdata(in: headerRange.upperBound..<received.count)
      guard let headerText = String(data: headerData, encoding: .utf8) else {
        finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1011, userInfo: [NSLocalizedDescriptionKey: "Invalid HTTP headers"])))
        return
      }
      let lines = headerText.components(separatedBy: "\r\n")
      guard let statusLine = lines.first else {
        finish(.failure(NSError(domain: "TideHandPinnedTransport", code: -1011, userInfo: [NSLocalizedDescriptionKey: "Missing HTTP status line"])))
        return
      }
      let statusParts = statusLine.split(separator: " ", maxSplits: 2)
      let statusCode = statusParts.count >= 2 ? (Int(statusParts[1]) ?? 0) : 0
      var respHeaders: [String: String] = [:]
      for line in lines.dropFirst() {
        if let colon = line.firstIndex(of: ":") {
          let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
          let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
          respHeaders[name] = value
        }
      }
      let decodedBodyData: Data
      if let te = respHeaders["transfer-encoding"], te.lowercased().contains("chunked") {
        decodedBodyData = Self.decodeChunkedBody(rawBody)
      } else {
        decodedBodyData = rawBody
      }
      let bodyText = String(data: decodedBodyData, encoding: .utf8) ?? ""
      finish(.success([
        "status": statusCode,
        "headers": respHeaders,
        "body": bodyText,
      ]))
    }

    conn.stateUpdateHandler = { state in
      switch state {
      case .ready:
        conn.send(content: payload, completion: .contentProcessed { sendErr in
          if let err = sendErr {
            finish(.failure(err))
          } else {
            receiveLoop()
          }
        })
      case .failed(let err):
        finish(.failure(err))
      default:
        break
      }
    }
    conn.start(queue: queue)
  }

  private static func decodeChunkedBody(_ data: Data) -> Data {
    var out = Data()
    var cursor = 0
    let crlf = Data("\r\n".utf8)
    while cursor < data.count {
      guard let lineEnd = data.range(of: crlf, in: cursor..<data.count) else { break }
      let sizeStr = String(data: data.subdata(in: cursor..<lineEnd.lowerBound), encoding: .ascii)?
        .split(separator: ";").first?
        .trimmingCharacters(in: .whitespaces) ?? ""
      guard let chunkSize = Int(sizeStr, radix: 16), chunkSize >= 0 else { break }
      cursor = lineEnd.upperBound
      if chunkSize == 0 { break }
      let chunkEnd = min(data.count, cursor + chunkSize)
      out.append(data.subdata(in: cursor..<chunkEnd))
      cursor = min(data.count, chunkEnd + 2)
    }
    return out
  }

  // MARK: - Pinned WebSocket over Apple Network.framework (NWProtocolTLS + NWProtocolWebSocket)

  private func handleWsConnect(socketId: String, opts: [String: Any]) throws {
    guard let urlString = opts["url"] as? String,
          let url = URL(string: urlString),
          url.scheme == "wss",
          let spkiPin = opts["spkiPin"] as? String,
          let tlsOptions = SpkiPinVerifier.makePinnedTlsOptions(spkiPin: spkiPin, verifyQueue: queue) else {
      throw NSError(domain: "TideHandPinnedTransport", code: -1, userInfo: [NSLocalizedDescriptionKey: "INVALID_WS_PIN_OPTIONS"])
    }

    let wsOptions = NWProtocolWebSocket.Options()
    wsOptions.autoReplyPing = true
    wsOptions.maximumMessageSize = maxWebSocketMessageBytes

    let params = NWParameters(tls: tlsOptions, tcp: NWProtocolTCP.Options())
    params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)

    let conn = NWConnection(to: .url(url), using: params)
    var closed = false

    let emitClose: (Int, String) -> Void = { [weak self] code, reason in
      guard !closed else { return }
      closed = true
      self?.sockets.removeValue(forKey: socketId)
      conn.cancel()
      self?.sendEvent("onWsClose", ["socketId": socketId, "code": code, "reason": reason])
    }

    func receiveMessage() {
      conn.receiveMessage { [weak self] content, context, _, error in
        if let err = error {
          self?.sendEvent("onWsError", ["socketId": socketId, "message": err.localizedDescription])
          emitClose(1006, err.localizedDescription)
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
        if !closed {
          receiveMessage()
        }
      }
    }

    conn.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        self?.sendEvent("onWsOpen", ["socketId": socketId])
        receiveMessage()
      case .failed(let err):
        self?.sendEvent("onWsError", ["socketId": socketId, "message": err.localizedDescription])
        emitClose(1006, err.localizedDescription)
      case .cancelled:
        emitClose(1000, "")
      default:
        break
      }
    }

    conn.viabilityUpdateHandler = { isViable in
      if !isViable && !closed {
        emitClose(1006, "network_unviable")
      }
    }

    queue.async {
      if let prev = self.sockets.removeValue(forKey: socketId) {
        prev.cancel()
      }
      self.sockets[socketId] = conn
      conn.start(queue: self.queue)
    }
  }

  private func handleWsSend(socketId: String, data: String) {
    queue.async {
      guard let conn = self.sockets[socketId] else { return }
      let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
      let context = NWConnection.ContentContext(identifier: "text", metadata: [metadata])
      conn.send(content: Data(data.utf8), contentContext: context, isComplete: true, completion: .idempotent)
    }
  }

  private func handleWsClose(socketId: String, code: Int, reason: String) {
    queue.async {
      guard let conn = self.sockets.removeValue(forKey: socketId) else { return }
      let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
      metadata.closeCode = NWProtocolWebSocket.CloseCode.protocolCode(.normalClosure)
      let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
      conn.send(content: Data(reason.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { _ in
        conn.cancel()
      })
    }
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
