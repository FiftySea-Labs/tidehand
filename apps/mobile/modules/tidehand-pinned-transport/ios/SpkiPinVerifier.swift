import CryptoKit
import Foundation
import Network
import Security

/// Extracts the exact DER-encoded `SubjectPublicKeyInfo` (SPKI) TLV from an X.509 v1/v3 certificate.
/// Walking the ASN.1 DER structure directly works identically across ECDSA P-256/P-384, RSA, and Ed25519,
/// matching Node `x509.publicKey.export({ type: 'spki', format: 'der' })` and Android `cert.publicKey.encoded`.
enum SpkiPinVerifier {
  struct DerElement {
    let tag: UInt8
    let start: Int
    let contentStart: Int
    let end: Int
  }

  static func readDerElement(_ bytes: Data, at offset: Int) -> DerElement? {
    let base = bytes.startIndex
    guard offset >= 0, offset < bytes.count else { return nil }
    let tag = bytes[base + offset]
    // Reject high-tag-number multi-octet tags; standard X.509 TBS fields use single-octet tags.
    guard (tag & 0x1f) != 0x1f else { return nil }
    var idx = offset + 1
    guard idx < bytes.count else { return nil }
    let firstLen = bytes[base + idx]
    idx += 1

    let length: Int
    if firstLen < 0x80 {
      length = Int(firstLen)
    } else {
      let numBytes = Int(firstLen & 0x7f)
      guard numBytes > 0, numBytes <= 4, idx + numBytes <= bytes.count else { return nil }
      var acc = 0
      for _ in 0..<numBytes {
        acc = (acc << 8) | Int(bytes[base + idx])
        idx += 1
      }
      length = acc
    }

    let end = idx + length
    guard end <= bytes.count, end >= idx else { return nil }
    return DerElement(tag: tag, start: offset, contentStart: idx, end: end)
  }

  static func extractSpkiDer(fromCertDer certDer: Data) -> Data? {
    let base = certDer.startIndex
    // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }
    guard let certSeq = readDerElement(certDer, at: 0), certSeq.tag == 0x30 else { return nil }
    // tbsCertificate ::= SEQUENCE { [0] version OPTIONAL, serialNumber, signature, issuer, validity, subject, spki, ... }
    guard let tbsSeq = readDerElement(certDer, at: certSeq.contentStart), tbsSeq.tag == 0x30 else { return nil }

    var cursor = tbsSeq.contentStart
    guard let firstField = readDerElement(certDer, at: cursor) else { return nil }
    // Optional explicit [0] version tag (0xA0)
    if firstField.tag == 0xa0 {
      cursor = firstField.end
    }

    // Skip 5 mandatory fields: serialNumber, signature, issuer, validity, subject.
    for _ in 0..<5 {
      guard let field = readDerElement(certDer, at: cursor), field.end <= tbsSeq.end else { return nil }
      cursor = field.end
    }

    // Next element is SubjectPublicKeyInfo (SEQUENCE).
    guard let spki = readDerElement(certDer, at: cursor), spki.tag == 0x30, spki.end <= tbsSeq.end else {
      return nil
    }
    return certDer.subdata(in: (base + spki.start)..<(base + spki.end))
  }

  static func decodeBase64Url(_ input: String) -> Data? {
    // Enforce exact 43-character unpadded base64url charset for 32-byte SHA-256 digests.
    guard input.count == 43 else { return nil }
    for scalar in input.unicodeScalars {
      let v = scalar.value
      let ok =
        (v >= 0x41 && v <= 0x5a) || // A-Z
        (v >= 0x61 && v <= 0x7a) || // a-z
        (v >= 0x30 && v <= 0x39) || // 0-9
        v == 0x2d || v == 0x5f      // - or _
      if !ok { return nil }
    }
    let b64 = input.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
    guard let decoded = Data(base64Encoded: b64), decoded.count == 32 else {
      return nil
    }
    return decoded
  }

  static func encodeBase64Url(_ data: Data) -> String {
    return data
      .base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  static func formatShortFingerprint(digest: Data) -> String {
    guard digest.count >= 8 else { return "" }
    let hex = digest.prefix(8).map { String(format: "%02X", $0) }.joined()
    let chars = Array(hex)
    return "\(String(chars[0..<4]))-\(String(chars[4..<8]))-\(String(chars[8..<12]))-\(String(chars[12..<16]))"
  }

  static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
      diff |= a[a.startIndex + i] ^ b[b.startIndex + i]
    }
    return diff == 0
  }

  static func extractLeafSpkiDigest(from secTrust: SecTrust) -> Data? {
    guard let chain = SecTrustCopyCertificateChain(secTrust) as? [SecCertificate],
          let leaf = chain.first else {
      return nil
    }
    let certDer = SecCertificateCopyData(leaf) as Data
    guard let spkiDer = extractSpkiDer(fromCertDer: certDer) else { return nil }
    return Data(SHA256.hash(data: spkiDer))
  }

  static func makePinnedTlsOptions(
    spkiPin: String,
    verifyQueue: DispatchQueue,
    onPinMismatch: (() -> Void)? = nil
  ) -> NWProtocolTLS.Options? {
    guard let expectedBytes = decodeBase64Url(spkiPin), expectedBytes.count == 32 else {
      return nil
    }
    let tlsOptions = NWProtocolTLS.Options()
    sec_protocol_options_set_min_tls_protocol_version(tlsOptions.securityProtocolOptions, .TLSv12)
    sec_protocol_options_set_verify_block(
      tlsOptions.securityProtocolOptions,
      { _, secTrustObj, completionHandler in
        let secTrust = sec_trust_copy_ref(secTrustObj).takeRetainedValue()
        guard let actualDigest = extractLeafSpkiDigest(from: secTrust) else {
          onPinMismatch?()
          completionHandler(false)
          return
        }
        let matched = constantTimeEqual(actualDigest, expectedBytes)
        if !matched {
          onPinMismatch?()
        }
        completionHandler(matched)
      },
      verifyQueue
    )
    return tlsOptions
  }
}
