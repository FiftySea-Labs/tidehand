import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  isPrivateRfc1918Ipv4,
  isTailscaleIpv4,
  isTailscaleIpv6,
  normalizeDirectEndpointHint,
} from '@tidehand/remote-protocol';

export const MAX_CUSTOM_DIRECT_ENDPOINTS = 8;
const TAILSCALE_CACHE_TTL_MS = 60_000;
const TAILSCALE_PROBE_TIMEOUT_MS = 1_500;
const OVERLAY_IFACE_RE = /^(?:tailscale|wg|zt|utun|tun|tap)/i;
const EXPLICIT_MESH_IFACE_RE = /^(?:tailscale|wg|zt)/i;
const VALID_HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export interface TailscaleStatusInfo {
  running: boolean;
  dnsName?: string;
  addresses: string[];
  httpsEnabled: boolean;
}

export interface OverlayDirectSnapshot {
  tailscaleDetected: boolean;
  tailscaleDnsName?: string;
  detectedEndpoints: string[];
  customEndpoints: string[];
  endpoints: string[];
}

function isBenchmarkFakeIp(address: string): boolean {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function isLinkLocalIpv4(address: string): boolean {
  return address.startsWith('169.254.');
}

/**
 * Classifies an incoming `/v1/lan` peer remote IP as `'overlay'` when it originates
 * from Tailscale / CGNAT virtual space (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`),
 * and `'lan'` otherwise.
 */
export function classifyDirectPeerRoute(remoteAddress?: string): 'lan' | 'overlay' {
  if (!remoteAddress) return 'lan';
  const cleaned = remoteAddress.trim().replace(/^::ffff:/i, '');
  if (isTailscaleIpv4(cleaned) || isTailscaleIpv6(cleaned)) {
    return 'overlay';
  }
  return 'lan';
}

/**
 * Discovers virtual LAN / overlay IP addresses (Tailscale `100.64.0.0/10` and
 * `fd7a:115c:a1e0::/48`, plus WireGuard / ZeroTier private addresses) without
 * polluting physical LAN pairing candidates and while strictly excluding proxy
 * Fake-IP (`198.18-19.0.0/15`) and link-local (`169.254.0.0/16`) ranges.
 */
export function selectOverlayDirectAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const scored: Array<{ address: string; priority: number }> = [];
  const seen = new Set<string>();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    const isOverlayIface = OVERLAY_IFACE_RE.test(ifaceName);
    const isExplicitMesh = EXPLICIT_MESH_IFACE_RE.test(ifaceName);
    if (!isOverlayIface) continue;

    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4') {
        if (isLinkLocalIpv4(entry.address) || isBenchmarkFakeIp(entry.address)) continue;
        if (isTailscaleIpv4(entry.address)) {
          if (!seen.has(entry.address)) {
            seen.add(entry.address);
            scored.push({ address: entry.address, priority: isExplicitMesh ? 100 : 90 });
          }
          continue;
        }
        // Only include RFC1918 addresses on explicit WireGuard/ZeroTier interfaces,
        // avoiding generic corporate/VPN utun interfaces whose RFC1918 space is non-routable.
        if (isExplicitMesh && isPrivateRfc1918Ipv4(entry.address)) {
          if (!seen.has(entry.address)) {
            seen.add(entry.address);
            scored.push({ address: entry.address, priority: 80 });
          }
        }
      } else if (entry.family === 'IPv6') {
        if (isTailscaleIpv6(entry.address)) {
          const bracketed = `[${entry.address}]`;
          if (!seen.has(bracketed)) {
            seen.add(bracketed);
            scored.push({ address: bracketed, priority: 70 });
          }
        }
      }
    }
  }

  scored.sort((a, b) => b.priority - a.priority);
  return scored.map((item) => item.address);
}

/**
 * Parses `tailscale status --json` output into a minimal, validated view.
 * Supports both Tailscale and Headscale `tailscale status --json` payloads.
 */
export function parseTailscaleStatusJson(raw: string): TailscaleStatusInfo | null {
  if (!raw || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const backendState = typeof obj.BackendState === 'string' ? obj.BackendState : '';
  const running = backendState === 'Running';

  const self =
    obj.Self && typeof obj.Self === 'object' && !Array.isArray(obj.Self)
      ? (obj.Self as Record<string, unknown>)
      : undefined;

  let dnsName: string | undefined;
  if (typeof self?.DNSName === 'string') {
    const cleaned = self.DNSName.trim().replace(/\.$/, '').toLowerCase();
    if (VALID_HOSTNAME_RE.test(cleaned)) {
      dnsName = cleaned;
    }
  }

  const addresses: string[] = [];
  if (Array.isArray(self?.TailscaleIPs)) {
    for (const rawIp of self.TailscaleIPs) {
      if (typeof rawIp !== 'string') continue;
      const ip = rawIp.trim();
      if (isTailscaleIpv4(ip)) {
        addresses.push(ip);
      } else if (isTailscaleIpv6(ip)) {
        addresses.push(`[${ip}]`);
      }
    }
  }

  const certDomains = Array.isArray(obj.CertDomains) ? obj.CertDomains.filter((d) => typeof d === 'string' && d.trim()) : [];
  const capMap =
    self?.CapMap && typeof self.CapMap === 'object' && !Array.isArray(self.CapMap)
      ? (self.CapMap as Record<string, unknown>)
      : undefined;
  const httpsEnabled = certDomains.length > 0 || Boolean(capMap && 'https' in capMap);

  return {
    running,
    ...(dnsName ? { dnsName } : {}),
    addresses,
    httpsEnabled,
  };
}

/** Standard CLI search locations for Finder-launched Electron apps without shell PATH. */
export function listTailscaleCliCandidates(home = homedir()): string[] {
  return [
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
    '/run/current-system/sw/bin/tailscale',
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    join(home, 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale'),
  ];
}

function buildTailscaleCliEnv(): NodeJS.ProcessEnv {
  const pathEnv = [process.env.PATH ?? '', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean)
    .join(delimiter);
  return {
    ...process.env,
    PATH: pathEnv,
    // Forces the macOS Tailscale app binary to run in CLI mode rather than focusing the GUI.
    TAILSCALE_BE_CLI: '1',
  };
}

/** Probes local Tailscale CLI status asynchronously with a strict short timeout. */
export async function probeTailscaleStatus(
  candidates: readonly string[] = listTailscaleCliCandidates(),
): Promise<TailscaleStatusInfo | null> {
  const executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable) return null;

  return new Promise<TailscaleStatusInfo | null>((resolve) => {
    execFile(
      executable,
      ['status', '--json'],
      {
        timeout: TAILSCALE_PROBE_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        env: buildTailscaleCliEnv(),
        windowsHide: true,
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(parseTailscaleStatusJson(stdout));
      },
    );
  });
}

/** Validates and normalizes user-configured custom direct endpoints (max 8, deduplicated). */
export function normalizeCustomDirectEndpoints(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeDirectEndpointHint(item);
    if (normalized && !out.includes(normalized)) {
      out.push(normalized);
      if (out.length >= MAX_CUSTOM_DIRECT_ENDPOINTS) break;
    }
  }
  return out;
}

/**
 * Builds the prioritized list of direct overlay endpoints for a listening LAN port:
 * 1. User-configured custom direct endpoints (e.g. `wss://mac.tail1234.ts.net`, WireGuard IP:port);
 * 2. Tailscale MagicDNS `<dnsName>:<port>` (iOS ATS-safe via `*.ts.net`);
 * 3. Detected overlay interface addresses (`100.64.0.0/10`, `wg*`, `zt*`, Tailscale IPv6).
 */
export function buildOverlayDirectEndpoints(params: {
  port?: number;
  customEndpoints?: readonly string[];
  tailscale?: TailscaleStatusInfo | null;
  interfaces?: ReturnType<typeof networkInterfaces>;
}): OverlayDirectSnapshot {
  const customEndpoints = normalizeCustomDirectEndpoints(params.customEndpoints ?? []);
  const detectedEndpoints: string[] = [];

  const pushDetected = (raw: string) => {
    const normalized = normalizeDirectEndpointHint(raw);
    if (normalized && !detectedEndpoints.includes(normalized)) {
      detectedEndpoints.push(normalized);
    }
  };

  if (params.port && params.port > 0) {
    if (params.tailscale?.running && params.tailscale.dnsName) {
      pushDetected(`${params.tailscale.dnsName}:${params.port}`);
    }
    for (const addr of params.tailscale?.running ? params.tailscale.addresses : []) {
      pushDetected(`${addr}:${params.port}`);
    }
    for (const addr of selectOverlayDirectAddresses(params.interfaces)) {
      pushDetected(`${addr}:${params.port}`);
    }
  }

  const endpoints: string[] = [];
  for (const item of [...customEndpoints, ...detectedEndpoints]) {
    if (!endpoints.includes(item)) {
      endpoints.push(item);
      if (endpoints.length >= MAX_CUSTOM_DIRECT_ENDPOINTS) break;
    }
  }

  const tailscaleDetected = Boolean(
    params.tailscale?.running ||
      detectedEndpoints.some((ep) => {
        const host = ep.replace(/^wss?:\/\//i, '').split('/')[0] ?? '';
        const ip = host.split(':')[0] ?? '';
        return isTailscaleIpv4(ip);
      }),
  );

  return {
    tailscaleDetected,
    ...(params.tailscale?.running && params.tailscale.dnsName
      ? { tailscaleDnsName: params.tailscale.dnsName }
      : {}),
    detectedEndpoints,
    customEndpoints,
    endpoints,
  };
}

/**
 * Lightweight cached overlay discovery helper for the desktop Host service.
 * Refreshes Tailscale MagicDNS status asynchronously in the background without
 * blocking Electron startup or session handshakes.
 */
export function createOverlayDirectDiscovery(options?: {
  probeTailscale?: () => Promise<TailscaleStatusInfo | null>;
  getInterfaces?: () => ReturnType<typeof networkInterfaces>;
  cacheTtlMs?: number;
  now?: () => number;
}) {
  const now = options?.now ?? Date.now;
  const cacheTtlMs = options?.cacheTtlMs ?? TAILSCALE_CACHE_TTL_MS;
  const probe = options?.probeTailscale ?? (() => probeTailscaleStatus());
  const getInterfaces = options?.getInterfaces ?? (() => networkInterfaces());

  let cachedTailscale: TailscaleStatusInfo | null = null;
  let lastProbedAt = 0;
  let probeInFlight: Promise<TailscaleStatusInfo | null> | undefined;

  function triggerRefresh(force = false): Promise<TailscaleStatusInfo | null> {
    if (!force && lastProbedAt > 0 && now() - lastProbedAt < cacheTtlMs) {
      return Promise.resolve(cachedTailscale);
    }
    if (probeInFlight) return probeInFlight;
    probeInFlight = probe()
      .then((info) => {
        cachedTailscale = info;
        lastProbedAt = now();
        return info;
      })
      .catch(() => {
        lastProbedAt = now();
        return cachedTailscale;
      })
      .finally(() => {
        probeInFlight = undefined;
      });
    return probeInFlight;
  }

  return {
    refresh(force = false): Promise<TailscaleStatusInfo | null> {
      return triggerRefresh(force);
    },
    getSnapshot(params: { port?: number; customEndpoints?: readonly string[] }): OverlayDirectSnapshot {
      // Trigger a non-blocking refresh when cache is cold or stale.
      if (lastProbedAt === 0 || now() - lastProbedAt >= cacheTtlMs) {
        void triggerRefresh(false);
      }
      return buildOverlayDirectEndpoints({
        port: params.port,
        customEndpoints: params.customEndpoints,
        tailscale: cachedTailscale,
        interfaces: getInterfaces(),
      });
    },
  };
}

export type OverlayDirectDiscovery = ReturnType<typeof createOverlayDirectDiscovery>;
