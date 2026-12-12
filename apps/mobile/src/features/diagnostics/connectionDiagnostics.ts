import type { ConnectionState, EffectiveAclView, RelayEnvironment } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import type { PushRegistrationStatus } from '../notifications/pushRegistration';
import { normalizeMobileCommit, UNKNOWN_MOBILE_COMMIT } from './buildInfo';
import type { RedactedConnectivityProbeSummary } from './connectivityProbe';

export interface MobileDiagnosticEvent {
  at: number;
  hostId: string;
  route: string;
  event: string;
}

export interface MobileDiagnosticReportInput {
  appVersion: string;
  buildNumber?: string | null;
  gitCommit?: string | null;
  runtimeVersion?: string;
  otaUpdateId?: string | null;
  platform: string;
  language: MobileLanguage;
  relayEnv: RelayEnvironment;
  connectionState: ConnectionState;
  activeHost?: {
    hostId: string;
    hostName?: string;
    hostVersion?: string;
    hostCommit?: string;
    hostPubKey?: string;
    deviceId?: string;
    relayUrl?: string;
    lanHint?: string;
  } | null;
  hostCount: number;
  effectiveAcl: EffectiveAclView | null;
  pushStatus: PushRegistrationStatus | null;
  events: readonly MobileDiagnosticEvent[];
  lastConnectivityProbe?: RedactedConnectivityProbeSummary | null;
  now?: Date;
}

function sanitizeRelayHost(rawUrl?: string): string {
  if (!rawUrl) return 'none';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return 'invalid';
  }
}

function fingerprintPrefix(pubKey?: string): string {
  if (!pubKey) return 'none';
  return `${pubKey.slice(0, 12)}…`;
}

function normalizeRuntimeVersion(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '[object Object]') return 'unknown';
  return trimmed;
}

function sanitizeDiagnosticReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, '_')
    .slice(0, 64);
  return cleaned || undefined;
}

function formatOptionalIsoTimestamp(ts: unknown): string | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Generates a strictly redacted mobile connection diagnostic report.
 *
 * Security invariant:
 * - NEVER includes private keys, `relayToken`, `pushSealSecret`, chat content,
 *   or host absolute filesystem paths.
 */
export function buildRedactedMobileDiagnostics(input: MobileDiagnosticReportInput): string {
  const generatedAt = (input.now ?? new Date()).toISOString();
  const conn = input.connectionState;
  const nextRetryAtIso = conn.kind === 'reconnecting' ? formatOptionalIsoTimestamp(conn.nextRetryAt) : undefined;
  const sanitizedReason = conn.kind === 'reconnecting' ? sanitizeDiagnosticReason(conn.reason) : undefined;
  const connectionExtra =
    conn.kind === 'reconnecting'
      ? {
          attempt: conn.attempt,
          ...(nextRetryAtIso ? { nextRetryAt: nextRetryAtIso } : {}),
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
        }
      : conn.kind === 'connecting'
        ? { attempt: conn.attempt }
        : conn.kind === 'host_offline'
          ? { offlineReason: conn.reason }
          : conn.kind === 'protocol_incompatible'
            ? {
                incompatible: {
                  ...(conn.direction ? { direction: conn.direction } : {}),
                  ...(conn.requiredVersion ? { requiredVersion: conn.requiredVersion } : {}),
                  ...(conn.hostVersion ? { hostVersion: conn.hostVersion } : {}),
                },
              }
            : {};
  const payload = {
    schema: 'tidehand.mobile.diagnostics.v1',
    generatedAt,
    app: {
      version: input.appVersion,
      buildNumber: input.buildNumber ?? null,
      gitCommit: normalizeMobileCommit(input.gitCommit) ?? UNKNOWN_MOBILE_COMMIT,
      runtimeVersion: normalizeRuntimeVersion(input.runtimeVersion),
      otaUpdateId: input.otaUpdateId ?? 'embedded',
      platform: input.platform,
      language: input.language,
    },
    connection: {
      state: conn.kind,
      route: conn.kind === 'online' ? conn.route : 'none',
      ...connectionExtra,
      relayEnv: input.relayEnv,
      pairedHostCount: input.hostCount,
      activeHost: input.activeHost
        ? {
            hostId: input.activeHost.hostId,
            hostName: input.activeHost.hostName ?? 'Mac',
            hostVersion: input.activeHost.hostVersion ?? 'unknown',
            hostCommit: normalizeMobileCommit(input.activeHost.hostCommit) ?? UNKNOWN_MOBILE_COMMIT,
            hostKeyFingerprint: fingerprintPrefix(input.activeHost.hostPubKey),
            deviceId: input.activeHost.deviceId ?? 'unknown',
            relayOrigin: sanitizeRelayHost(input.activeHost.relayUrl),
            hasLanHint: Boolean(input.activeHost.lanHint),
          }
        : null,
    },
    acl: input.effectiveAcl
      ? {
          isOwner: input.effectiveAcl.isOwner,
          preset: input.effectiveAcl.preset,
          aclVersion: input.effectiveAcl.aclVersion,
          botCount: Object.keys(input.effectiveAcl.botModes ?? {}).length,
          flowCount: Object.keys(input.effectiveAcl.flowModes ?? {}).length,
        }
      : { isOwner: true, preset: 'owner' },
    push: {
      registered: Boolean(input.pushStatus?.registered),
      reason: input.pushStatus?.reason ?? 'ok',
    },
    ...(input.lastConnectivityProbe ? { lastConnectivityProbe: input.lastConnectivityProbe } : {}),
    recentEvents: input.events.slice(0, 10).map((ev) => ({
      at: new Date(ev.at).toISOString(),
      hostId: ev.hostId,
      route: ev.route,
      event: ev.event,
    })),
  };

  return JSON.stringify(payload, null, 2);
}
