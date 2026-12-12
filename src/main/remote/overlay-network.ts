import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  isPrivateRfc1918Ipv4,
  isPublicGlobalIpv6,
  isTailscaleIpv4,
  isTailscaleIpv6,
  normalizeDirectEndpointHint,
} from '@tidehand/remote-protocol';

export const MAX_CUSTOM_DIRECT_ENDPOINTS = 8;
export const MAX_PUBLIC_IPV6_ENDPOINTS = 2;
const OVERLAY_CACHE_TTL_MS = 60_000;
const OVERLAY_CLI_PROBE_TIMEOUT_MS = 1_500;
// Matches EasyTier virtual NICs (`easytier*`, `et0`, `et-mesh`, `et_0`, `et`) without ever matching `eth0` or `Ethernet`.
export const EASYTIER_IFACE_RE = /^(?:easytier|et(?=[0-9_-]|$))/i;
const OVERLAY_IFACE_RE = /^(?:tailscale|wg|zt|easytier|et(?=[0-9_-]|$)|utun|tun|tap)/i;
const EXPLICIT_MESH_IFACE_RE = /^(?:tailscale|wg|zt|easytier|et(?=[0-9_-]|$))/i;
const VIRTUAL_IFACE_RE =
  /^(?:lo|utun|tun|tap|ppp|ipsec|bridge|awdl|llw|anpi|docker|veth|vmnet|vboxnet|tailscale|wg|zt|easytier|et(?=[0-9_-]|$)|feth)/i;
const VALID_HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export interface TailscaleStatusInfo {
  running: boolean;
  dnsName?: string;
  addresses: string[];
  httpsEnabled: boolean;
}

export interface EasyTierStatusInfo {
  running: boolean;
  addresses: string[];
}

export interface OverlayDirectSnapshot {
  tailscaleDetected: boolean;
  tailscaleDnsName?: string;
  easyTierDetected: boolean;
  easyTierAddresses: string[];
  publicIpv6Enabled: boolean;
  publicIpv6Endpoints: string[];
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

function normalizePeerIp(rawAddress: string): string {
  return rawAddress
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/i, '')
    .split('%')[0]!
    .toLowerCase();
}

function sameIpv4Slash24(a: string, b: string): boolean {
  const pa = a.split('.');
  const pb = b.split('.');
  return pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2];
}

/**
 * Classifies an incoming `/v1/lan` peer remote IP as `'overlay'` when it originates
 * from Tailscale / CGNAT virtual space (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`),
 * a known virtual mesh subnet (e.g. EasyTier / WireGuard), or a global unicast public IPv6
 * address (`2000::/3`), and `'lan'` otherwise.
 */
export function classifyDirectPeerRoute(
  remoteAddress?: string,
  knownOverlayAddresses?: readonly string[],
): 'lan' | 'overlay' {
  if (!remoteAddress) return 'lan';
  const cleaned = normalizePeerIp(remoteAddress);
  if (!cleaned) return 'lan';
  if (isTailscaleIpv4(cleaned) || isTailscaleIpv6(cleaned) || isPublicGlobalIpv6(cleaned)) {
    return 'overlay';
  }
  // Heuristic: match virtual mesh RFC 1918 peers within the same /24 subnet as a known overlay interface.
  // Used strictly for UI route classification (`'overlay'` vs `'lan'`); does not affect E2EE or M18 ACL enforcement.
  if (knownOverlayAddresses && knownOverlayAddresses.length > 0 && isPrivateRfc1918Ipv4(cleaned)) {
    for (const candidate of knownOverlayAddresses) {
      const normalized = normalizePeerIp(candidate);
      if (isPrivateRfc1918Ipv4(normalized) && sameIpv4Slash24(cleaned, normalized)) {
        return 'overlay';
      }
    }
  }
  return 'lan';
}

/**
 * Discovers globally routable public IPv6 unicast addresses (`2000::/3`) on physical
 * network interfaces, excluding virtual/VPN/TUN interfaces, link-local, ULA, and
 * documentation prefixes. Returns bracketed IPv6 host strings (max 2).
 */
export function selectPublicIpv6Addresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const scored: Array<{ address: string; priority: number }> = [];
  const seen = new Set<string>();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_IFACE_RE.test(ifaceName)) continue;
    const isPrimaryPhysical = /^(?:en0|en1|wlan0|wlp|eth0|enp)/i.test(ifaceName);

    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv6' || entry.internal) continue;
      const addr = entry.address.split('%')[0]!.trim().toLowerCase();
      if (!isPublicGlobalIpv6(addr)) continue;
      const bracketed = `[${addr}]`;
      if (seen.has(bracketed)) continue;
      seen.add(bracketed);
      const priority = (isPrimaryPhysical ? 100 : 50) + (ifaceName.toLowerCase() === 'en0' ? 10 : 0);
      scored.push({ address: bracketed, priority });
    }
  }

  scored.sort((a, b) => b.priority - a.priority);
  return scored.slice(0, MAX_PUBLIC_IPV6_ENDPOINTS).map((item) => item.address);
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

  const certDomains = Array.isArray(obj.CertDomains)
    ? obj.CertDomains.filter((d) => typeof d === 'string' && d.trim())
    : [];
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
        timeout: OVERLAY_CLI_PROBE_TIMEOUT_MS,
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

function extractSafeEasyTierIpv4(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().split('/')[0]?.trim() ?? '';
  if (!cleaned || isLinkLocalIpv4(cleaned) || isBenchmarkFakeIp(cleaned)) return null;
  if (isPrivateRfc1918Ipv4(cleaned) || isTailscaleIpv4(cleaned)) {
    return cleaned;
  }
  return null;
}

/**
 * Parses `easytier-cli -o json node` output into a minimal validated view.
 * Accepts both flat (`ipv4_addr` / `virtual_ipv4`) and nested (`node_info`) JSON shapes
 * while strictly rejecting Fake-IP (`198.18.0.0/15`), loopback, link-local, and public IPv4s.
 */
export function parseEasyTierNodeJson(raw: string): EasyTierStatusInfo | null {
  if (!raw || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const nested =
    root.node_info && typeof root.node_info === 'object' && !Array.isArray(root.node_info)
      ? (root.node_info as Record<string, unknown>)
      : undefined;

  const addresses: string[] = [];
  const pushCandidate = (value: unknown) => {
    const valid = extractSafeEasyTierIpv4(value);
    if (valid && !addresses.includes(valid)) {
      addresses.push(valid);
    }
  };

  for (const source of [root, nested]) {
    if (!source) continue;
    pushCandidate(source.ipv4_addr);
    pushCandidate(source.virtual_ipv4);
    pushCandidate(source.virtual_ip);
    pushCandidate(source.ipv4);
    if (typeof source.ipv4_addr === 'object' && source.ipv4_addr !== null && !Array.isArray(source.ipv4_addr)) {
      const addrObj = source.ipv4_addr as Record<string, unknown>;
      pushCandidate(addrObj.address);
      pushCandidate(addrObj.addr);
    }
  }

  return {
    running: addresses.length > 0,
    addresses,
  };
}

/** Standard EasyTier CLI search locations for Finder-launched Electron apps without shell PATH. */
export function listEasyTierCliCandidates(home = homedir()): string[] {
  return [
    '/opt/homebrew/bin/easytier-cli',
    '/usr/local/bin/easytier-cli',
    '/usr/bin/easytier-cli',
    '/run/current-system/sw/bin/easytier-cli',
    'C:\\Program Files\\EasyTier\\easytier-cli.exe',
    'C:\\Program Files (x86)\\EasyTier\\easytier-cli.exe',
    '/Applications/EasyTier.app/Contents/MacOS/easytier-cli',
    join(home, 'Applications', 'EasyTier.app', 'Contents', 'MacOS', 'easytier-cli'),
    join(home, '.local', 'bin', 'easytier-cli'),
  ];
}

/** Probes local EasyTier CLI node status asynchronously with a strict short timeout. */
export async function probeEasyTierStatus(
  candidates: readonly string[] = listEasyTierCliCandidates(),
): Promise<EasyTierStatusInfo | null> {
  const executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable) return null;

  return new Promise<EasyTierStatusInfo | null>((resolve) => {
    execFile(
      executable,
      ['-o', 'json', 'node'],
      {
        timeout: OVERLAY_CLI_PROBE_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        env: buildTailscaleCliEnv(),
        windowsHide: true,
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(parseEasyTierNodeJson(stdout));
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
 * 1. User-configured custom direct endpoints (e.g. `wss://mac.tail1234.ts.net`, custom reverse proxy, WireGuard IP:port);
 * 2. Tailscale MagicDNS `<dnsName>:<port>` (iOS ATS-safe via `*.ts.net`);
 * 3. EasyTier RFC 1918 `<ip>:<port>` (iOS/Android/Desktop ATS-safe);
 * 4. Detected overlay interface addresses (`100.64.0.0/10`, `wg*`, `zt*`, `easytier*`, Tailscale IPv6);
 * 5. Opt-in global unicast public IPv6 `[<gua>]:<port>` when `allowPublicIpv6Direct` is explicitly enabled.
 */
export function buildOverlayDirectEndpoints(params: {
  port?: number;
  customEndpoints?: readonly string[];
  tailscale?: TailscaleStatusInfo | null;
  easyTier?: EasyTierStatusInfo | null;
  allowPublicIpv6Direct?: boolean;
  interfaces?: ReturnType<typeof networkInterfaces>;
}): OverlayDirectSnapshot {
  const customEndpoints = normalizeCustomDirectEndpoints(params.customEndpoints ?? []);
  const detectedEndpoints: string[] = [];
  const easyTierAddresses: string[] = [];
  const publicIpv6Enabled = params.allowPublicIpv6Direct === true;
  const publicIpv6Endpoints: string[] = [];

  const pushDetected = (raw: string) => {
    const normalized = normalizeDirectEndpointHint(raw);
    if (normalized && !detectedEndpoints.includes(normalized)) {
      detectedEndpoints.push(normalized);
    }
  };

  const ifaces = params.interfaces ?? networkInterfaces();

  if (params.easyTier?.running) {
    for (const addr of params.easyTier.addresses) {
      if (!easyTierAddresses.includes(addr)) easyTierAddresses.push(addr);
    }
  }
  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!EASYTIER_IFACE_RE.test(ifaceName)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const valid = extractSafeEasyTierIpv4(entry.address);
      if (valid && !easyTierAddresses.includes(valid)) {
        easyTierAddresses.push(valid);
      }
    }
  }

  if (params.port && params.port > 0) {
    if (params.tailscale?.running && params.tailscale.dnsName) {
      pushDetected(`${params.tailscale.dnsName}:${params.port}`);
    }
    for (const addr of easyTierAddresses) {
      pushDetected(`${addr}:${params.port}`);
    }
    for (const addr of params.tailscale?.running ? params.tailscale.addresses : []) {
      pushDetected(`${addr}:${params.port}`);
    }
    for (const addr of selectOverlayDirectAddresses(ifaces)) {
      pushDetected(`${addr}:${params.port}`);
    }
    if (publicIpv6Enabled) {
      for (const addr of selectPublicIpv6Addresses(ifaces)) {
        const normalized = normalizeDirectEndpointHint(`${addr}:${params.port}`);
        if (normalized && !publicIpv6Endpoints.includes(normalized)) {
          publicIpv6Endpoints.push(normalized);
        }
      }
    }
  }

  const endpoints: string[] = [];
  for (const item of [...customEndpoints, ...detectedEndpoints, ...publicIpv6Endpoints]) {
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
    ...(params.tailscale?.running && params.tailscale.dnsName ? { tailscaleDnsName: params.tailscale.dnsName } : {}),
    easyTierDetected: easyTierAddresses.length > 0,
    easyTierAddresses,
    publicIpv6Enabled,
    publicIpv6Endpoints,
    detectedEndpoints,
    customEndpoints,
    endpoints,
  };
}

/**
 * Lightweight cached overlay discovery helper for the desktop Host service.
 * Refreshes Tailscale and EasyTier status asynchronously in the background without
 * blocking Electron startup or session handshakes.
 */
export function createOverlayDirectDiscovery(options?: {
  probeTailscale?: () => Promise<TailscaleStatusInfo | null>;
  probeEasyTier?: () => Promise<EasyTierStatusInfo | null>;
  getInterfaces?: () => ReturnType<typeof networkInterfaces>;
  cacheTtlMs?: number;
  now?: () => number;
}) {
  const now = options?.now ?? Date.now;
  const cacheTtlMs = options?.cacheTtlMs ?? OVERLAY_CACHE_TTL_MS;
  const probeTs = options?.probeTailscale ?? (() => probeTailscaleStatus());
  const probeEt = options?.probeEasyTier ?? (() => probeEasyTierStatus());
  const getInterfaces = options?.getInterfaces ?? (() => networkInterfaces());

  let cachedTailscale: TailscaleStatusInfo | null = null;
  let cachedEasyTier: EasyTierStatusInfo | null = null;
  let lastProbedAt = 0;
  let probeInFlight: Promise<TailscaleStatusInfo | null> | undefined;

  function triggerRefresh(force = false): Promise<TailscaleStatusInfo | null> {
    if (!force && lastProbedAt > 0 && now() - lastProbedAt < cacheTtlMs) {
      return Promise.resolve(cachedTailscale);
    }
    if (probeInFlight) return probeInFlight;
    probeInFlight = Promise.all([probeTs().catch(() => cachedTailscale), probeEt().catch(() => cachedEasyTier)])
      .then(([tsInfo, etInfo]) => {
        cachedTailscale = tsInfo;
        cachedEasyTier = etInfo;
        lastProbedAt = now();
        return tsInfo;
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
    getKnownOverlayAddresses(): string[] {
      const out = new Set<string>();
      for (const addr of cachedEasyTier?.addresses ?? []) out.add(addr);
      for (const addr of cachedTailscale?.addresses ?? []) out.add(addr);
      for (const addr of selectOverlayDirectAddresses(getInterfaces())) out.add(addr);
      return [...out];
    },
    getSnapshot(params: {
      port?: number;
      customEndpoints?: readonly string[];
      allowPublicIpv6Direct?: boolean;
    }): OverlayDirectSnapshot {
      // Trigger a non-blocking refresh when cache is cold or stale.
      if (lastProbedAt === 0 || now() - lastProbedAt >= cacheTtlMs) {
        void triggerRefresh(false);
      }
      return buildOverlayDirectEndpoints({
        port: params.port,
        customEndpoints: params.customEndpoints,
        tailscale: cachedTailscale,
        easyTier: cachedEasyTier,
        allowPublicIpv6Direct: params.allowPublicIpv6Direct,
        interfaces: getInterfaces(),
      });
    },
  };
}

export type OverlayDirectDiscovery = ReturnType<typeof createOverlayDirectDiscovery>;
