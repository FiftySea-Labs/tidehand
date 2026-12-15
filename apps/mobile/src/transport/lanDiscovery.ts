import {
  decodeBase64Url,
  encodeBase64Url,
  type MobileAppState,
  type MobileNetworkKind,
  type RemoteCryptoProvider,
} from '@tidehand/remote-protocol';
import { clearLanFailureCache } from '@tidehand/remote-client';
import {
  addLanServiceLostListener,
  addLanServiceResolvedListener,
  startNativeLanDiscovery,
  stopNativeLanDiscovery,
  type LostLanServiceEvent,
  type ResolvedLanServiceEvent,
} from '../../modules/tidehand-lan-discovery';
import { mobileCryptoProvider } from './mobileCrypto';
import type { PairedHostCredential } from './secureStore';

export const LAN_DISCOVERY_MAX_HINTS_PER_HOST = 4;
export const LAN_DISCOVERY_PROBE_COOLDOWN_MS = 10_000;
export const LAN_DISCOVERY_FAILURE_BACKOFF_MS = 60_000;
export const LAN_DISCOVERY_HOST_BACKOFF_BASE_MS = 10_000;
export const LAN_DISCOVERY_HOST_BACKOFF_MAX_MS = 300_000;

const IPV4_STRICT_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const INSTANCE_FP_RE = /^th-([A-Za-z0-9_-]{12})$/;

/**
 * Computes the 12-character base64url SHA-256 fingerprint of a paired host's
 * Ed25519 public key, matching `src/main/remote/identity.ts` (`hid` in mDNS TXT).
 */
export function computeHostFingerprint12(
  hostPubKeyB64u: string,
  crypto: RemoteCryptoProvider = mobileCryptoProvider,
): string | null {
  const trimmed = hostPubKeyB64u.trim();
  if (!trimmed) return null;
  try {
    const pubBytes = decodeBase64Url(trimmed);
    if (!pubBytes || pubBytes.length === 0) return null;
    return encodeBase64Url(crypto.sha256(pubBytes)).slice(0, 12);
  } catch {
    return null;
  }
}

/**
 * Strict RFC 1918 + RFC 3927 link-local IPv4 validator.
 * Rejects loopback (`127.x`), public routable IPs, CGNAT (`100.64.x`),
 * zero-network (`0.x`), IPv6, and malformed/leading-zero octets to prevent SSRF.
 */
export function isPrivateLanIpv4(raw: string): boolean {
  const match = IPV4_STRICT_RE.exec(raw);
  if (!match) return false;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const part = match[i]!;
    if (part.length > 1 && part.startsWith('0')) return false;
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) return false;
    octets.push(val);
  }
  const [a, b] = octets as [number, number, number, number];
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local)
  if (a === 169 && b === 254) return true;
  return false;
}

export function buildPairedFingerprintIndex(
  creds: Iterable<Pick<PairedHostCredential, 'hostId' | 'hostPubKey'>>,
  crypto: RemoteCryptoProvider = mobileCryptoProvider,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const cred of creds) {
    const fp = computeHostFingerprint12(cred.hostPubKey, crypto);
    if (fp) {
      index.set(fp, cred.hostId);
    }
  }
  return index;
}

export interface ValidatedLanCandidate {
  hostId: string;
  fingerprint: string;
  endpoint: string;
  ip: string;
  port: number;
}

/**
 * Applies layers 1–3 of mDNS security validation on a resolved service event:
 * 1. `txt.v === '1'` and `txt.hid` (or `th-<fp>` instance name) matches a paired host;
 * 2. `port` is in `1..65535` and matches `txt.p` when present;
 * 3. Only private RFC1918 / link-local IPv4 addresses are accepted.
 */
export function validateResolvedLanService(
  event: ResolvedLanServiceEvent,
  pairedByFingerprint: ReadonlyMap<string, string>,
): ValidatedLanCandidate[] {
  if (!event || typeof event !== 'object') return [];
  const txt = event.txt && typeof event.txt === 'object' ? event.txt : {};

  // Layer 1: Protocol version & paired host allowlist.
  if (txt.v !== '1') return [];
  const rawHid = typeof txt.hid === 'string' ? txt.hid.trim() : '';
  const instanceMatch = typeof event.instanceName === 'string' ? INSTANCE_FP_RE.exec(event.instanceName.trim()) : null;
  const fingerprint = rawHid || instanceMatch?.[1] || '';
  if (!fingerprint) return [];
  const hostId = pairedByFingerprint.get(fingerprint);
  if (!hostId) return [];

  // Layer 2: Valid TCP port & TXT port consistency.
  const port = event.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  if (typeof txt.p === 'string' && txt.p.trim().length > 0) {
    const txtPort = Number(txt.p.trim());
    if (!Number.isInteger(txtPort) || txtPort !== port) return [];
  }

  // Layer 3: Strict RFC1918 / link-local IPv4 filter.
  const rawAddresses = Array.isArray(event.addresses) ? event.addresses : [];
  const out: ValidatedLanCandidate[] = [];
  const seen = new Set<string>();
  for (const addr of rawAddresses) {
    if (typeof addr !== 'string') continue;
    const ip = addr.trim();
    if (!isPrivateLanIpv4(ip)) continue;
    const endpoint = `${ip}:${port}`;
    if (seen.has(endpoint)) continue;
    seen.add(endpoint);
    out.push({ hostId, fingerprint, endpoint, ip, port });
  }
  return out;
}

export function mergeLanHintsForHost(
  existing: readonly string[] | undefined,
  discoveredEndpoints: readonly string[],
  maxHints = LAN_DISCOVERY_MAX_HINTS_PER_HOST,
  verifiedHint?: string | null,
): string[] {
  const limit = Math.max(1, maxHints);
  const cleanVerified = verifiedHint?.trim() || '';
  const merged: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    merged.push(trimmed);
  };

  // Place the last E2EE-verified LAN endpoint at index 0 (highest priority) ahead of
  // unverified mDNS candidates so verified LAN connections are always attempted first
  // and spoofed advertisements cannot evict or demote the real host address.
  if (cleanVerified) {
    add(cleanVerified);
  }
  for (const endpoint of discoveredEndpoints) {
    add(endpoint);
  }
  if (existing) {
    for (const endpoint of existing) {
      add(endpoint);
    }
  }

  return merged.slice(0, limit);
}

export interface LanDiscoveryNativeAdapter {
  startDiscovery: () => boolean;
  stopDiscovery: () => boolean;
  addResolvedListener: (cb: (ev: ResolvedLanServiceEvent) => void) => { remove: () => void };
  addLostListener: (cb: (ev: LostLanServiceEvent) => void) => { remove: () => void };
}

export const defaultLanDiscoveryNativeAdapter: LanDiscoveryNativeAdapter = {
  startDiscovery: startNativeLanDiscovery,
  stopDiscovery: stopNativeLanDiscovery,
  addResolvedListener: addLanServiceResolvedListener,
  addLostListener: addLanServiceLostListener,
};

export interface LanDiscoveryCoordinatorDeps {
  adapter?: LanDiscoveryNativeAdapter;
  crypto?: RemoteCryptoProvider;
  now?: () => number;
  probeCooldownMs?: number;
  failureBackoffMs?: number;
  hostBackoffBaseMs?: number;
  hostBackoffMaxMs?: number;
  clearLanFailureCache?: (hostId?: string) => void;
  getExistingHints: (hostId: string) => readonly string[] | undefined;
  getVerifiedHint?: (hostId: string) => string | undefined;
  setHostHints: (hostId: string, hints: string[]) => void;
  onCandidateDiscovered: (hostId: string, endpoint: string) => void;
}

export interface LanDiscoveryCoordinator {
  setPairedHosts: (creds: Iterable<Pick<PairedHostCredential, 'hostId' | 'hostPubKey'>>) => void;
  setEnvironment: (state: { appState?: MobileAppState; networkKind?: MobileNetworkKind }) => void;
  handleServiceResolved: (event: ResolvedLanServiceEvent) => ValidatedLanCandidate[];
  markEndpointVerified: (hostId: string, endpoint: string) => void;
  markEndpointFailed: (hostId: string, endpoint: string, options?: { escalateHostBackoff?: boolean }) => void;
  isEndpointBackedOff: (hostId: string, endpoint: string) => boolean;
  isHostRateLimited: (hostId: string) => boolean;
  isDiscovering: () => boolean;
  dispose: () => void;
}

/**
 * Battery-aware, allowlist-filtered mDNS discovery coordinator.
 * Runs native discovery STRICTLY when `appState === 'active'` AND
 * `networkKind === 'wifi'` AND at least one paired host exists.
 */
export function createLanDiscoveryCoordinator(deps: LanDiscoveryCoordinatorDeps): LanDiscoveryCoordinator {
  const adapter = deps.adapter ?? defaultLanDiscoveryNativeAdapter;
  const crypto = deps.crypto ?? mobileCryptoProvider;
  const now = deps.now ?? Date.now;
  const probeCooldownMs = deps.probeCooldownMs ?? LAN_DISCOVERY_PROBE_COOLDOWN_MS;
  const failureBackoffMs = deps.failureBackoffMs ?? LAN_DISCOVERY_FAILURE_BACKOFF_MS;
  const hostBackoffBaseMs = deps.hostBackoffBaseMs ?? probeCooldownMs;
  const hostBackoffMaxMs = deps.hostBackoffMaxMs ?? LAN_DISCOVERY_HOST_BACKOFF_MAX_MS;
  const clearFailureCache = deps.clearLanFailureCache ?? clearLanFailureCache;

  let pairedByFingerprint = new Map<string, string>();
  let appState: MobileAppState = 'active';
  let networkKind: MobileNetworkKind = 'none';
  let discovering = false;
  let disposed = false;
  const lastProbedAtByCandidate = new Map<string, number>();
  const failedBackoffUntilByCandidate = new Map<string, number>();
  const hostRateLimitByHost = new Map<string, { nextAllowedAt: number; streak: number }>();
  const verifiedHintByHost = new Map<string, string>();

  const reconcileDiscovery = () => {
    if (disposed) return;
    const shouldRun = appState === 'active' && networkKind === 'wifi' && pairedByFingerprint.size > 0;
    if (shouldRun && !discovering) {
      discovering = adapter.startDiscovery();
    } else if (!shouldRun && discovering) {
      discovering = false;
      adapter.stopDiscovery();
    }
  };

  function isEndpointBackedOff(hostId: string, endpoint: string): boolean {
    const trimmed = endpoint.trim();
    if (!trimmed) return false;
    const key = `${hostId}|${trimmed}`;
    const until = failedBackoffUntilByCandidate.get(key);
    if (until === undefined) return false;
    if (now() >= until) {
      failedBackoffUntilByCandidate.delete(key);
      return false;
    }
    return true;
  }

  function isHostRateLimited(hostId: string): boolean {
    if (!hostId) return false;
    const state = hostRateLimitByHost.get(hostId);
    if (!state) return false;
    return now() < state.nextAllowedAt;
  }

  function advanceHostBackoff(hostId: string, currentNow: number): void {
    const prev = hostRateLimitByHost.get(hostId);
    const nextStreak = (prev?.streak ?? 0) + 1;
    const backoffMs = Math.min(hostBackoffMaxMs, hostBackoffBaseMs * 2 ** Math.min(nextStreak - 1, 10));
    hostRateLimitByHost.set(hostId, {
      nextAllowedAt: Math.max(prev?.nextAllowedAt ?? 0, currentNow + backoffMs),
      streak: nextStreak,
    });
  }

  function handleServiceResolved(event: ResolvedLanServiceEvent): ValidatedLanCandidate[] {
    if (disposed || appState !== 'active' || networkKind !== 'wifi') return [];
    const validated = validateResolvedLanService(event, pairedByFingerprint);
    if (validated.length === 0) return [];

    const currentNow = now();
    const accepted: ValidatedLanCandidate[] = [];
    const byHost = new Map<string, ValidatedLanCandidate[]>();

    // Layer 4: Per-hostId aggregate exponential rate limit + 60s failed-handshake negative
    // backoff + 10s per-candidate probe cooldown so rotating ip:port spoofs cannot storm.
    for (const candidate of validated) {
      const hostState = hostRateLimitByHost.get(candidate.hostId);
      if (hostState && currentNow < hostState.nextAllowedAt) {
        continue;
      }
      const cooldownKey = `${candidate.hostId}|${candidate.endpoint}`;
      const failedUntil = failedBackoffUntilByCandidate.get(cooldownKey);
      if (failedUntil !== undefined) {
        if (currentNow < failedUntil) {
          continue;
        }
        failedBackoffUntilByCandidate.delete(cooldownKey);
      }
      const lastAt = lastProbedAtByCandidate.get(cooldownKey);
      if (lastAt !== undefined && currentNow - lastAt < probeCooldownMs) {
        continue;
      }
      lastProbedAtByCandidate.set(cooldownKey, currentNow);
      accepted.push(candidate);
      const list = byHost.get(candidate.hostId) ?? [];
      list.push(candidate);
      byHost.set(candidate.hostId, list);
    }

    // Prune stale cooldown entries opportunistically.
    if (lastProbedAtByCandidate.size > 256) {
      for (const [key, ts] of lastProbedAtByCandidate.entries()) {
        if (currentNow - ts >= probeCooldownMs) {
          lastProbedAtByCandidate.delete(key);
        }
      }
    }

    for (const [hostId, candidates] of byHost.entries()) {
      advanceHostBackoff(hostId, currentNow);
      const endpoints = candidates.map((c) => c.endpoint);
      const protectedVerified = verifiedHintByHost.get(hostId) ?? deps.getVerifiedHint?.(hostId);
      const merged = mergeLanHintsForHost(
        deps.getExistingHints(hostId),
        endpoints,
        LAN_DISCOVERY_MAX_HINTS_PER_HOST,
        protectedVerified,
      );
      deps.setHostHints(hostId, merged);
      clearFailureCache(hostId);
      deps.onCandidateDiscovered(hostId, candidates[0]!.endpoint);
    }

    return accepted;
  }

  const resolvedSub = adapter.addResolvedListener((ev) => {
    handleServiceResolved(ev);
  });
  const lostSub = adapter.addLostListener(() => {
    // Lost announcements do not tear down an active authenticated LAN socket.
  });

  return {
    setPairedHosts(creds) {
      pairedByFingerprint = buildPairedFingerprintIndex(creds, crypto);
      reconcileDiscovery();
    },
    setEnvironment(state) {
      const prevNetwork = networkKind;
      if (state.appState !== undefined) appState = state.appState;
      if (state.networkKind !== undefined) networkKind = state.networkKind;
      if (prevNetwork !== 'wifi' && networkKind === 'wifi') {
        hostRateLimitByHost.clear();
      }
      reconcileDiscovery();
    },
    handleServiceResolved,
    markEndpointVerified(hostId, endpoint) {
      const trimmed = endpoint.trim();
      if (!hostId || !trimmed) return;
      verifiedHintByHost.set(hostId, trimmed);
      failedBackoffUntilByCandidate.delete(`${hostId}|${trimmed}`);
      hostRateLimitByHost.delete(hostId);
      const existing = deps.getExistingHints(hostId);
      if (existing) {
        deps.setHostHints(hostId, mergeLanHintsForHost(existing, [trimmed], LAN_DISCOVERY_MAX_HINTS_PER_HOST, trimmed));
      }
    },
    markEndpointFailed(hostId, endpoint, options) {
      const trimmed = endpoint.trim();
      if (!hostId || !trimmed) return;
      const currentNow = now();
      failedBackoffUntilByCandidate.set(`${hostId}|${trimmed}`, currentNow + failureBackoffMs);
      if (options?.escalateHostBackoff ?? true) {
        advanceHostBackoff(hostId, currentNow);
      }
      if (failedBackoffUntilByCandidate.size > 256) {
        for (const [key, until] of failedBackoffUntilByCandidate.entries()) {
          if (currentNow >= until) {
            failedBackoffUntilByCandidate.delete(key);
          }
        }
      }
    },
    isEndpointBackedOff,
    isHostRateLimited,
    isDiscovering: () => discovering,
    dispose() {
      disposed = true;
      resolvedSub.remove();
      lostSub.remove();
      if (discovering) {
        discovering = false;
        adapter.stopDiscovery();
      }
      lastProbedAtByCandidate.clear();
      failedBackoffUntilByCandidate.clear();
      hostRateLimitByHost.clear();
      verifiedHintByHost.clear();
    },
  };
}
