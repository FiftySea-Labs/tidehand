import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { encodeRelaySpkiPin, formatRelayPinShortCode } from '@tidehand/remote-protocol';

const AUTO_TLS_KEY_FILE = 'auto-tls-key.pem';
const AUTO_TLS_CERT_FILE = 'auto-tls-cert.pem';
const DEFAULT_VALIDITY_YEARS = 10;

// --- Minimal RFC 5280 ASN.1 DER primitives (zero external dependencies) ---

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.of(length);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.of(tag), derLength(content.byteLength), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.byteLength - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
    start++;
  }
  const trimmed = bytes.subarray(start);
  const needsZeroPad = (trimmed[0]! & 0x80) !== 0;
  return derTag(0x02, needsZeroPad ? Buffer.concat([Buffer.of(0x00), trimmed]) : trimmed);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.of(unusedBits), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.of(value ? 0xff : 0x00));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function derOid(dotString: string): Buffer {
  const arcs = dotString.split('.').map((part) => Number.parseInt(part, 10));
  const out: number[] = [arcs[0]! * 40 + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let val = arcs[i]!;
    const encoded: number[] = [val & 0x7f];
    val >>>= 7;
    while (val > 0) {
      encoded.unshift(0x80 | (val & 0x7f));
      val >>>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const tail =
    `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad2(year % 100)}${tail}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, '0')}${tail}`, 'ascii'));
}

function derContextExplicit(tagNum: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNum, content);
}

function parseIpv4Bytes(ip: string): Buffer | null {
  if (net.isIPv4(ip)) {
    return Buffer.from(ip.split('.').map((p) => Number.parseInt(p, 10)));
  }
  return null;
}

function parseIpv6Bytes(raw: string): Buffer | null {
  const ip = raw.replace(/^\[|\]$/g, '');
  if (!net.isIPv6(ip)) return null;
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts[1] ? parts[1].split(':') : [];
  // Handle IPv4-mapped tail if present (e.g. ::ffff:1.2.3.4).
  const expandV4Tail = (segs: string[]): string[] => {
    const last = segs[segs.length - 1];
    if (last && last.includes('.')) {
      const v4 = parseIpv4Bytes(last);
      if (!v4) return [];
      return [...segs.slice(0, -1), ((v4[0]! << 8) | v4[1]!).toString(16), ((v4[2]! << 8) | v4[3]!).toString(16)];
    }
    return segs;
  };
  const expLeft = expandV4Tail(left);
  const expRight = expandV4Tail(right);
  const missing = 8 - (expLeft.length + expRight.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...expLeft, ...Array<string>(missing).fill('0'), ...expRight];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

function buildSanExtension(sans: readonly string[]): Buffer {
  const entries: Buffer[] = [derTag(0x82, Buffer.from('tidehand-relay.invalid', 'ascii'))];
  const seen = new Set<string>(['tidehand-relay.invalid']);
  for (const raw of sans) {
    const cleaned = raw.trim().replace(/^\[|\]$/g, '');
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    const v4 = parseIpv4Bytes(cleaned);
    if (v4) {
      entries.push(derTag(0x87, v4));
      continue;
    }
    const v6 = parseIpv6Bytes(cleaned);
    if (v6) {
      entries.push(derTag(0x87, v6));
      continue;
    }
    if (/^[a-z0-9.-]{1,253}$/i.test(cleaned)) {
      entries.push(derTag(0x82, Buffer.from(cleaned.toLowerCase(), 'ascii')));
    }
  }
  return derSequence(derOid('2.5.29.17'), derOctetString(derSequence(...entries)));
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export interface AutoTlsMaterial {
  certPem: string;
  keyPem: string;
  spkiPin: string;
  shortFingerprint: string;
  validTo: string;
  createdNew: boolean;
}

/**
 * Computes the canonical 43-char base64url SHA-256(SPKI) pin and 16-char short verify code
 * from a PEM-encoded X.509 certificate.
 */
export function computeCertSpkiPin(certPem: string | Buffer): {
  spkiPin: string;
  shortFingerprint: string;
  validTo: string;
} {
  const x509 = new X509Certificate(certPem);
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  const digest = createHash('sha256').update(spkiDer).digest();
  const spkiPin = encodeRelaySpkiPin(digest);
  return {
    spkiPin,
    shortFingerprint: formatRelayPinShortCode(spkiPin),
    validTo: x509.validTo,
  };
}

/**
 * Generates a 10-year ECDSA P-256 self-signed X.509 v3 certificate purely via Node's
 * built-in `node:crypto` (zero external dependencies or `openssl` binary required).
 */
export function generateSelfSignedRelayCert(
  options: { sans?: readonly string[]; now?: () => number; validityYears?: number } = {},
): AutoTlsMaterial {
  const nowMs = (options.now ?? Date.now)();
  const validityYears = options.validityYears ?? DEFAULT_VALIDITY_YEARS;
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2) — RFC 5758 omits AlgorithmIdentifier parameters.
  const sigAlg = derSequence(derOid('1.2.840.10045.4.3.2'));
  const dn = derSequence(derSet(derSequence(derOid('2.5.4.3'), derUtf8String('TideHand Self-Hosted Relay'))));
  const notBefore = new Date(nowMs - 5 * 60 * 1000);
  const notAfter = new Date(nowMs + validityYears * 365.25 * 24 * 60 * 60 * 1000);
  const validity = derSequence(derTime(notBefore), derTime(notAfter));
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const extBasicConstraints = derSequence(derOid('2.5.29.19'), derBoolean(true), derOctetString(derSequence()));
  // KeyUsage: digitalSignature (bit 0 => 0x80 with 7 unused bits).
  const extKeyUsage = derSequence(
    derOid('2.5.29.15'),
    derBoolean(true),
    derOctetString(derBitString(Buffer.of(0x80), 7)),
  );
  // ExtendedKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1).
  const extEku = derSequence(derOid('2.5.29.37'), derOctetString(derSequence(derOid('1.3.6.1.5.5.7.3.1'))));
  const extSan = buildSanExtension(options.sans ?? []);

  const extensions = derContextExplicit(3, derSequence(extBasicConstraints, extKeyUsage, extEku, extSan));

  const tbsCertificate = derSequence(
    derContextExplicit(0, derInteger(Buffer.of(0x02))),
    derInteger(serialBytes),
    sigAlg,
    dn,
    validity,
    dn,
    spkiDer,
    extensions,
  );

  const signatureDer = sign('sha256', tbsCertificate, { key: privateKey, dsaEncoding: 'der' });
  const certDer = derSequence(tbsCertificate, sigAlg, derBitString(signatureDer, 0));

  const certPem = derToPem('CERTIFICATE', certDer);
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const info = computeCertSpkiPin(certPem);

  return {
    certPem,
    keyPem,
    spkiPin: info.spkiPin,
    shortFingerprint: info.shortFingerprint,
    validTo: info.validTo,
    createdNew: true,
  };
}

function atomicWriteFile(filePath: string, content: string, mode: number): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, filePath);
}

/**
 * Loads persisted `--auto-tls` cert/key from `dataDir`, or generates and persists a new
 * long-lived ECDSA P-256 certificate so the relay SPKI pin stays stable across restarts.
 */
export function loadOrCreateAutoTlsMaterial(
  options: { dataDir?: string; sans?: readonly string[]; now?: () => number } = {},
): AutoTlsMaterial {
  if (options.dataDir) {
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const keyPath = join(options.dataDir, AUTO_TLS_KEY_FILE);
    const certPath = join(options.dataDir, AUTO_TLS_CERT_FILE);
    if (existsSync(keyPath) && existsSync(certPath)) {
      const keyPem = readFileSync(keyPath, 'utf8');
      const certPem = readFileSync(certPath, 'utf8');
      // Verify cert & private key match before reusing.
      const x509 = new X509Certificate(certPem);
      const pubFromKey = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
      const pubFromCert = x509.publicKey.export({ type: 'spki', format: 'der' });
      if (Buffer.compare(pubFromKey, pubFromCert) !== 0) {
        throw new Error('AUTO_TLS_KEY_CERT_MISMATCH');
      }
      const info = computeCertSpkiPin(certPem);
      return {
        certPem,
        keyPem,
        spkiPin: info.spkiPin,
        shortFingerprint: info.shortFingerprint,
        validTo: info.validTo,
        createdNew: false,
      };
    }

    const created = generateSelfSignedRelayCert({ sans: options.sans, now: options.now });
    atomicWriteFile(keyPath, created.keyPem, 0o600);
    atomicWriteFile(certPath, created.certPem, 0o644);
    return created;
  }

  return generateSelfSignedRelayCert({ sans: options.sans, now: options.now });
}
