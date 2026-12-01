const encoder = new TextEncoder();

export function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(encoder.encode(JSON.stringify(value)));
}

/**
 * Parses a PEM-encoded PKCS#8 private key (including `\n`-escaped secrets) into
 * raw DER bytes suitable for `crypto.subtle.importKey('pkcs8', ...)`.
 */
export function pemToDerBytes(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, '\n');
  const b64 = normalized
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  if (!b64) {
    throw new Error('Empty PEM key material');
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function importEs256PrivateKey(pkcs8Pem: string): Promise<CryptoKey> {
  const der = pemToDerBytes(pkcs8Pem);
  return crypto.subtle.importKey(
    'pkcs8',
    der as BufferSource,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

export async function importRs256PrivateKey(pkcs8Pem: string): Promise<CryptoKey> {
  const der = pemToDerBytes(pkcs8Pem);
  return crypto.subtle.importKey(
    'pkcs8',
    der as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/**
 * Signs an Apple APNs provider JWT with ES256 (ECDSA P-256 + SHA-256).
 * WebCrypto returns IEEE P1363 raw 64-byte `r || s`, matching RFC 7515 ES256.
 */
export async function signEs256Jwt(params: {
  key: CryptoKey;
  keyId: string;
  teamId: string;
  issuedAtSec: number;
}): Promise<string> {
  const header = base64UrlEncodeJson({ alg: 'ES256', kid: params.keyId });
  const payload = base64UrlEncodeJson({ iss: params.teamId, iat: params.issuedAtSec });
  const signingInput = `${header}.${payload}`;
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    params.key,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;
}

/** Signs a Google OAuth2 Service Account JWT assertion with RS256. */
export async function signRs256Jwt(params: {
  key: CryptoKey;
  keyId?: string | null;
  payload: Record<string, unknown>;
}): Promise<string> {
  const header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT' };
  if (params.keyId) header.kid = params.keyId;
  const encodedHeader = base64UrlEncodeJson(header);
  const encodedPayload = base64UrlEncodeJson(params.payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sigBuf = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    params.key,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}
