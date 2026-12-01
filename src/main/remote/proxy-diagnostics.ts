import { networkInterfaces } from 'node:os';
import { hasCachedMacSystemProxy } from './proxy-agent';

const DROP_WINDOW_MS = 30 * 60_000;
const MAX_RECORDED_DROPS = 12;
const PROXY_300S_MIN_MS = 270_000;
const PROXY_300S_MAX_MS = 330_000;
const PERIODIC_MIN_MS = 60_000;
const PERIODIC_MAX_MS = 600_000;

export interface RelayDisconnectSample {
  at: number;
  uptimeMs: number;
  code: number;
  reason?: string;
}

export interface RelayDiagnosticsSummary {
  /** True when recent unexpected drops show a periodic proxy-cut pattern (e.g. 300s idle/session limit) or repeated handshake timeouts. */
  suspectedProxyCut: boolean;
  /** True when system proxy env vars, macOS system proxy, or a Clash/Mihomo-style 198.18.0.0/15 TUN interface is present. */
  proxyTunDetected: boolean;
  /** True when an OS-level HTTP/HTTPS system proxy (e.g. macOS scutil) is enabled. */
  systemProxyDetected?: boolean;
  /** Estimated periodic disconnect interval in seconds when a regular cycle is detected. */
  periodicCutIntervalSec?: number;
  recentUnexpectedDrops: number;
  recentHandshakeTimeouts: number;
  lastDropAt?: number;
  lastDropUptimeSec?: number;
  lastDropCode?: number;
}

/**
 * Read-only detection of local system proxy environment variables or TUN Fake-IP
 * interfaces (`198.18.0.0/15`, common with Clash Verge / Mihomo / Surge TUN).
 */
export function detectLocalProxyOrTun(
  env: NodeJS.ProcessEnv = process.env,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): boolean {
  const proxyEnvKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of proxyEnvKeys) {
    if (typeof env[key] === 'string' && env[key]!.trim().length > 0) {
      return true;
    }
  }
  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!/^(?:utun|tun|tap)/i.test(ifaceName)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const parts = entry.address.split('.').map(Number);
      if (parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tracks unexpected outbound relay disconnects and handshake timeouts on the
 * desktop host to surface plain-language proxy bypass guidance without ever
 * mutating user system proxy configuration (M02 §11.4).
 */
export function createRelayProxyDiagnostics(options?: {
  now?: () => number;
  detectProxy?: () => boolean;
  detectSystemProxy?: () => boolean;
}) {
  const now = options?.now ?? Date.now;
  const detectProxy = options?.detectProxy ?? (() => detectLocalProxyOrTun());
  const detectSystemProxy = options?.detectSystemProxy ?? (() => hasCachedMacSystemProxy());
  const drops: RelayDisconnectSample[] = [];
  const handshakeTimeouts: number[] = [];

  function prune(): void {
    const cutoff = now() - DROP_WINDOW_MS;
    while (drops.length > 0 && drops[0]!.at < cutoff) drops.shift();
    while (handshakeTimeouts.length > 0 && handshakeTimeouts[0]! < cutoff) handshakeTimeouts.shift();
  }

  function estimatePeriodicCutIntervalSec(): number | undefined {
    // Pattern 1: >=2 unexpected drops clustered in the classic 300s (270-330s) proxy node cutoff window.
    const band300 = drops.filter((d) => d.uptimeMs >= PROXY_300S_MIN_MS && d.uptimeMs <= PROXY_300S_MAX_MS);
    if (band300.length >= 2) {
      const avgMs = band300.reduce((sum, item) => sum + item.uptimeMs, 0) / band300.length;
      return Math.round(avgMs / 1000);
    }

    // Pattern 2: >=3 drops in the 60s-600s range whose uptimes cluster tightly within +/-15% of the mean.
    const candidates = drops.filter((d) => d.uptimeMs >= PERIODIC_MIN_MS && d.uptimeMs <= PERIODIC_MAX_MS);
    if (candidates.length >= 3) {
      const recent = candidates.slice(-3);
      const avgMs = recent.reduce((sum, item) => sum + item.uptimeMs, 0) / recent.length;
      const tight = recent.every((item) => Math.abs(item.uptimeMs - avgMs) <= avgMs * 0.15);
      if (tight) {
        return Math.round(avgMs / 1000);
      }
    }
    return undefined;
  }

  return {
    recordUnexpectedDisconnect(sample: { uptimeMs: number; code: number; reason?: string }): void {
      prune();
      drops.push({
        at: now(),
        uptimeMs: Math.max(0, sample.uptimeMs),
        code: sample.code,
        ...(sample.reason ? { reason: sample.reason } : {}),
      });
      if (drops.length > MAX_RECORDED_DROPS) {
        drops.splice(0, drops.length - MAX_RECORDED_DROPS);
      }
    },
    recordHandshakeTimeout(): void {
      prune();
      handshakeTimeouts.push(now());
      if (handshakeTimeouts.length > MAX_RECORDED_DROPS) {
        handshakeTimeouts.splice(0, handshakeTimeouts.length - MAX_RECORDED_DROPS);
      }
    },
    reset(): void {
      drops.length = 0;
      handshakeTimeouts.length = 0;
    },
    getSummary(): RelayDiagnosticsSummary {
      prune();
      const systemProxyDetected = detectSystemProxy();
      const proxyTunDetected = detectProxy() || systemProxyDetected;
      const periodicCutIntervalSec = estimatePeriodicCutIntervalSec();
      const suspectedProxyCut =
        periodicCutIntervalSec !== undefined ||
        handshakeTimeouts.length >= 3 ||
        (proxyTunDetected && handshakeTimeouts.length >= 2);
      const last = drops[drops.length - 1];
      return {
        suspectedProxyCut,
        proxyTunDetected,
        ...(systemProxyDetected ? { systemProxyDetected: true } : {}),
        ...(periodicCutIntervalSec !== undefined ? { periodicCutIntervalSec } : {}),
        recentUnexpectedDrops: drops.length,
        recentHandshakeTimeouts: handshakeTimeouts.length,
        ...(last
          ? {
              lastDropAt: last.at,
              lastDropUptimeSec: Math.round(last.uptimeMs / 1000),
              lastDropCode: last.code,
            }
          : {}),
      };
    },
  };
}

export type RelayProxyDiagnostics = ReturnType<typeof createRelayProxyDiagnostics>;
