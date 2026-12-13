import {
  evaluateRelayInfoCompatibility,
  isValidRelaySpkiPin,
  parseRelayConnectionInput,
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
  type RelayTlsMode,
} from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';
import { inspectRelayTlsPin, isSelfSignedOrUntrustedTlsError } from './pinned-tls-agent';
import { performRelayHttpWithProxyMode, resolveSystemProxyForUrl, type RelayProxyMode } from './proxy-agent';

export interface ProbeRelayServerOptions {
  url: unknown;
  /** Optional explicit 43-char base64url SPKI pin (overrides pin parsed from `th-relay://#pin=...`). */
  spkiPin?: unknown;
  /**
   * When true (explicit user "Test" click in Settings), allows a zero-credential read-only
   * TLS handshake to discover a self-signed relay's SPKI fingerprint for human TOFU verification.
   */
  discoverPin?: boolean;
  proxyMode: RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  timeoutMs?: number;
}

export interface DiscoveredRelayPinInfo {
  spkiPin: string;
  shortFingerprint: string;
  validTo: string;
}

export interface ProbeRelayServerResult {
  ok: true;
  url: string;
  isIpLiteral: boolean;
  protocolVersion: number;
  product: string;
  runtime?: string;
  capabilities: string[];
  missingRecommendedCapabilities: string[];
  upgradeRecommended: boolean;
  registrationSecretRequired: boolean;
  tlsMode?: RelayTlsMode;
  /** Present when the user supplied a pin (or parsed one from `th-relay://#pin=...`). */
  spkiPin?: string;
  /** True when the relay uses a self-signed cert not yet pinned by the user; UI must ask human TOFU confirmation. */
  needsPinConfirmation?: boolean;
  discoveredPin?: DiscoveredRelayPinInfo;
  /** One-time extracted `#key=` secret from a pasted `th-relay://` URI (never stored during probe). */
  parsedRegisterSecretPresent?: boolean;
  latencyMs: number;
}

/**
 * Probes a Relay server's `/v1/info` endpoint with proxy-mode support, SPKI pin verification,
 * optional zero-credential TOFU discovery for self-signed IP:port relays, and protocol compatibility checks.
 */
export async function probeRelayServer(options: ProbeRelayServerOptions): Promise<ProbeRelayServerResult> {
  if (typeof options.url !== 'string' || !options.url.trim()) {
    throw new HostError('INVALID_RELAY_URL');
  }
  let parsed: ReturnType<typeof parseRelayConnectionInput>;
  try {
    parsed = parseRelayConnectionInput(options.url);
  } catch (err) {
    if (err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_PIN') {
      throw new HostError('INVALID_RELAY_PIN');
    }
    throw new HostError('INVALID_RELAY_URL');
  }

  let effectivePin = parsed.spkiPin;
  if (typeof options.spkiPin === 'string' && options.spkiPin.trim()) {
    const trimmedPin = options.spkiPin.trim();
    if (!isValidRelaySpkiPin(trimmedPin)) {
      throw new HostError('INVALID_RELAY_PIN');
    }
    effectivePin = trimmedPin;
  }

  const timeoutMs = options.timeoutMs ?? 5_000;
  const started = Date.now();

  const fetchInfo = async (spkiPin?: string) => {
    const res = await performRelayHttpWithProxyMode({
      url: new URL('/v1/info', parsed.baseUrl),
      method: 'GET',
      timeoutMs,
      proxyMode: options.proxyMode,
      resolveSystemProxy: options.resolveSystemProxy,
      ...(spkiPin ? { spkiPin } : {}),
    });
    if (!res.ok) throw new HostError('RELAY_UNREACHABLE', { status: res.status });
    const body = (await res.json()) as unknown;
    const compat = evaluateRelayInfoCompatibility(body, REMOTE_PROTOCOL_VERSION);
    if (!compat.compatible) {
      throw new HostError('PROTOCOL_VERSION_MISMATCH', {
        expected: compat.expectedProtocolVersion,
        actual: compat.actualProtocolVersion,
      });
    }
    return compat;
  };

  try {
    const compat = await fetchInfo(effectivePin);
    return {
      ok: true,
      url: parsed.baseUrl,
      isIpLiteral: parsed.isIpLiteral,
      protocolVersion: compat.protocolVersion,
      product: compat.product,
      ...(compat.runtime ? { runtime: compat.runtime } : {}),
      capabilities: compat.capabilities,
      missingRecommendedCapabilities: compat.missingRecommendedCapabilities,
      upgradeRecommended: compat.upgradeRecommended,
      registrationSecretRequired: compat.registrationSecretRequired,
      ...(compat.tlsMode ? { tlsMode: compat.tlsMode } : {}),
      ...(effectivePin ? { spkiPin: effectivePin } : {}),
      ...(parsed.registerSecret ? { parsedRegisterSecretPresent: true } : {}),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof HostError) throw err;
    if (err instanceof RemoteProtocolError && err.code === 'RELAY_TLS_PIN_MISMATCH') {
      throw new HostError('RELAY_TLS_PIN_MISMATCH');
    }
    // Zero-credential read-only TOFU pin discovery on explicit user Test when hitting a self-signed relay.
    if (
      options.discoverPin &&
      !effectivePin &&
      parsed.baseUrl.startsWith('https://') &&
      isSelfSignedOrUntrustedTlsError(err)
    ) {
      try {
        const resolveProxy = async (): Promise<string | undefined> => {
          if (options.resolveSystemProxy) {
            return await options.resolveSystemProxy(parsed.baseUrl).catch(() => undefined);
          }
          return await resolveSystemProxyForUrl(parsed.baseUrl).catch(() => undefined);
        };
        let inspected: Awaited<ReturnType<typeof inspectRelayTlsPin>>;
        if (options.proxyMode === 'system') {
          const proxyUrl = await resolveProxy();
          inspected = await inspectRelayTlsPin({ url: parsed.baseUrl, proxyUrl, timeoutMs });
        } else {
          try {
            inspected = await inspectRelayTlsPin({ url: parsed.baseUrl, timeoutMs });
          } catch (directInspectErr) {
            if (options.proxyMode === 'auto') {
              const proxyUrl = await resolveProxy();
              if (proxyUrl) {
                inspected = await inspectRelayTlsPin({ url: parsed.baseUrl, proxyUrl, timeoutMs });
              } else {
                throw directInspectErr;
              }
            } else {
              throw directInspectErr;
            }
          }
        }
        const compat = await fetchInfo(inspected.spkiPin);
        return {
          ok: true,
          url: parsed.baseUrl,
          isIpLiteral: parsed.isIpLiteral,
          protocolVersion: compat.protocolVersion,
          product: compat.product,
          ...(compat.runtime ? { runtime: compat.runtime } : {}),
          capabilities: compat.capabilities,
          missingRecommendedCapabilities: compat.missingRecommendedCapabilities,
          upgradeRecommended: compat.upgradeRecommended,
          registrationSecretRequired: compat.registrationSecretRequired,
          ...(compat.tlsMode ? { tlsMode: compat.tlsMode } : {}),
          needsPinConfirmation: true,
          discoveredPin: {
            spkiPin: inspected.spkiPin,
            shortFingerprint: inspected.shortFingerprint,
            validTo: inspected.validTo,
          },
          ...(parsed.registerSecret ? { parsedRegisterSecretPresent: true } : {}),
          latencyMs: Date.now() - started,
        };
      } catch (tofuErr) {
        if (tofuErr instanceof HostError) throw tofuErr;
      }
    }
    throw new HostError('RELAY_UNREACHABLE');
  }
}
