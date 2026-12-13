import { createHash, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {
  decodeBase64Url,
  encodeRelaySpkiPin,
  formatRelayPinShortCode,
  isValidRelaySpkiPin,
  RemoteProtocolError,
} from '@tidehand/remote-protocol';

export interface InspectedRelayTlsPin {
  spkiPin: string;
  shortFingerprint: string;
  validTo: string;
  subject: string;
}

const UNTRUSTED_CERT_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_UNTRUSTED',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

/**
 * Returns true when an error (or its nested `cause`) represents a self-signed or
 * untrusted TLS certificate rejection eligible for explicit user TOFU confirmation.
 */
export function isSelfSignedOrUntrustedTlsError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === 'object' && current !== null) {
      const rec = current as { code?: unknown; message?: unknown; cause?: unknown };
      if (typeof rec.code === 'string' && UNTRUSTED_CERT_CODES.has(rec.code)) {
        return true;
      }
      if (typeof rec.message === 'string') {
        const msg = rec.message.toLowerCase();
        if (
          msg.includes('self-signed') ||
          msg.includes('self signed') ||
          msg.includes('unable to verify the first certificate') ||
          msg.includes('altnames') ||
          msg.includes('cert_altname_invalid')
        ) {
          return true;
        }
      }
      current = rec.cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Computes the canonical 43-char base64url SHA-256(SPKI) digest from an established TLSSocket.
 */
export function extractPeerSpkiPin(socket: tls.TLSSocket): InspectedRelayTlsPin {
  const x509 = socket.getPeerX509Certificate();
  if (!x509) {
    throw new RemoteProtocolError('RELAY_TLS_PIN_MISMATCH', { reason: 'missing_peer_certificate' });
  }
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
  const digest = createHash('sha256').update(spkiDer).digest();
  const spkiPin = encodeRelaySpkiPin(digest);
  return {
    spkiPin,
    shortFingerprint: formatRelayPinShortCode(spkiPin),
    validTo: x509.validTo,
    subject: x509.subject,
  };
}

/**
 * Verifies in constant time that a connected TLSSocket's leaf certificate SPKI SHA-256
 * matches `expectedPin`. Destroys the socket immediately on any mismatch (fail-closed).
 */
export function attachSpkiPinVerifier(socket: tls.TLSSocket, expectedPin: string): void {
  const expectedBytes = isValidRelaySpkiPin(expectedPin) ? decodeBase64Url(expectedPin) : null;
  if (!expectedBytes || expectedBytes.byteLength !== 32) {
    socket.destroy(new RemoteProtocolError('INVALID_RELAY_PIN'));
    return;
  }
  socket.once('secureConnect', () => {
    try {
      const inspected = extractPeerSpkiPin(socket);
      const actualBytes = decodeBase64Url(inspected.spkiPin);
      if (!actualBytes || actualBytes.byteLength !== 32 || !timingSafeEqual(actualBytes, expectedBytes)) {
        socket.destroy(
          new RemoteProtocolError('RELAY_TLS_PIN_MISMATCH', {
            actualShortFingerprint: inspected.shortFingerprint,
          }),
        );
      }
    } catch (err) {
      socket.destroy(err instanceof Error ? err : new RemoteProtocolError('RELAY_TLS_PIN_MISMATCH'));
    }
  });
}

class SpkiPinnedHttpsAgent extends https.Agent {
  constructor(private readonly spkiPin: string) {
    super({ keepAlive: false });
  }

  override createConnection(options: https.RequestOptions): tls.TLSSocket {
    const rawHost = String(options.host ?? options.hostname ?? '').replace(/^\[|\]$/g, '');
    const port = Number(options.port || 443);
    // Per RFC 6066 §3, never transmit a raw IP literal in TLS SNI.
    const servername = net.isIP(rawHost) === 0 && rawHost ? rawHost : undefined;
    const sock = tls.connect({
      host: rawHost,
      port,
      ...(servername ? { servername } : {}),
      minVersion: 'TLSv1.2',
      rejectUnauthorized: false,
    });
    attachSpkiPinVerifier(sock, this.spkiPin);
    return sock;
  }
}

/**
 * Creates a strictly scoped `https.Agent` for one SPKI-pinned self-hosted relay.
 * Never mutates process-wide `NODE_TLS_REJECT_UNAUTHORIZED`.
 */
export function createPinnedTlsAgent(spkiPin: string): https.Agent {
  if (!isValidRelaySpkiPin(spkiPin)) {
    throw new RemoteProtocolError('INVALID_RELAY_PIN');
  }
  return new SpkiPinnedHttpsAgent(spkiPin);
}

/**
 * Performs a zero-credential read-only TLS handshake to extract the peer leaf
 * certificate's SPKI SHA-256 fingerprint for explicit user TOFU confirmation.
 * Closes the socket immediately after handshake without sending any HTTP request.
 */
export function inspectRelayTlsPin(options: {
  url: string | URL;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<InspectedRelayTlsPin> {
  const targetUrl = options.url instanceof URL ? options.url : new URL(options.url);
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'wss:') {
    return Promise.reject(new RemoteProtocolError('INVALID_RELAY_URL'));
  }
  const host = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
  const servername = net.isIP(host) === 0 && host ? host : undefined;
  const timeoutMs = options.timeoutMs ?? 5_000;

  return new Promise<InspectedRelayTlsPin>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('RELAY_TLS_INSPECT_ABORTED'));
      return;
    }
    let settled = false;
    const sock = tls.connect({
      host,
      port,
      ...(servername ? { servername } : {}),
      minVersion: 'TLSv1.2',
      rejectUnauthorized: false,
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };

    const onAbort = () => fail(new Error('RELAY_TLS_INSPECT_ABORTED'));
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = timeoutMs > 0 ? setTimeout(() => fail(new Error('RELAY_TLS_INSPECT_TIMEOUT')), timeoutMs) : undefined;
    timer?.unref?.();

    sock.once('secureConnect', () => {
      if (settled) return;
      try {
        const info = extractPeerSpkiPin(sock);
        settled = true;
        cleanup();
        sock.destroy();
        resolve(info);
      } catch (err) {
        fail(err instanceof Error ? err : new Error('RELAY_TLS_INSPECT_FAILED'));
      }
    });
    sock.once('error', (err) => fail(err));
  });
}

/**
 * Returns a `resolveFetchForEndpoint` adapter for Node pairing clients:
 * uses standard `fetch` for unpinned endpoints and routes SPKI-pinned requests
 * through `performRequest` (scoped pinned TLS agent).
 */
export function createNodePinnedFetchResolver(
  performRequest: (opts: {
    url: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    headers?: Record<string, string>;
    body?: string;
    spkiPin?: string;
    signal?: AbortSignal;
  }) => Promise<{ status: number; getHeader(name: string): string | null; text(): Promise<string> }>,
  fallbackFetch: typeof fetch = fetch,
): (baseHttp: string, spkiPin?: string) => typeof fetch {
  return (_baseHttp: string, spkiPin?: string): typeof fetch => {
    if (!spkiPin) return fallbackFetch;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => {
            headers[k] = v;
          });
        } else if (Array.isArray(init.headers)) {
          for (const [k, v] of init.headers) headers[k] = v;
        } else {
          Object.assign(headers, init.headers);
        }
      }
      const res = await performRequest({
        url: reqUrl,
        method: (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE',
        headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
        spkiPin,
        signal: init?.signal ?? undefined,
      });
      const bodyText = await res.text();
      return new Response(bodyText, {
        status: res.status,
        headers: res.getHeader('retry-after') ? { 'retry-after': res.getHeader('retry-after')! } : undefined,
      });
    }) as typeof fetch;
  };
}
