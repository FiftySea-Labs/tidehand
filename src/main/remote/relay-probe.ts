import {
  evaluateRelayInfoCompatibility,
  REMOTE_PROTOCOL_VERSION,
  validateRelayBaseUrl,
} from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';
import { performRelayHttpWithProxyMode, type RelayProxyMode } from './proxy-agent';

export interface ProbeRelayServerOptions {
  url: unknown;
  proxyMode: RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  timeoutMs?: number;
}

export interface ProbeRelayServerResult {
  ok: true;
  url: string;
  protocolVersion: number;
  product: string;
  runtime?: string;
  capabilities: string[];
  missingRecommendedCapabilities: string[];
  upgradeRecommended: boolean;
  latencyMs: number;
}

/**
 * Probes a Relay server's `/v1/info` endpoint with proxy-mode support and protocol
 * compatibility checks for desktop Remote Access settings.
 */
export async function probeRelayServer(options: ProbeRelayServerOptions): Promise<ProbeRelayServerResult> {
  if (typeof options.url !== 'string' || !options.url.trim()) {
    throw new HostError('INVALID_RELAY_URL');
  }
  let baseUrl: string;
  try {
    baseUrl = validateRelayBaseUrl(options.url);
  } catch {
    throw new HostError('INVALID_RELAY_URL');
  }
  const started = Date.now();
  try {
    const res = await performRelayHttpWithProxyMode({
      url: new URL('/v1/info', baseUrl),
      method: 'GET',
      timeoutMs: options.timeoutMs ?? 5_000,
      proxyMode: options.proxyMode,
      resolveSystemProxy: options.resolveSystemProxy,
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
    return {
      ok: true,
      url: baseUrl,
      protocolVersion: compat.protocolVersion,
      product: compat.product,
      ...(compat.runtime ? { runtime: compat.runtime } : {}),
      capabilities: compat.capabilities,
      missingRecommendedCapabilities: compat.missingRecommendedCapabilities,
      upgradeRecommended: compat.upgradeRecommended,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('RELAY_UNREACHABLE');
  }
}
