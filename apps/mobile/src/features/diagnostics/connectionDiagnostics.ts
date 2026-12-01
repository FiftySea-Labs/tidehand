import type { ConnectionState, EffectiveAclView, RelayEnvironment } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import type { PushRegistrationStatus } from '../notifications/pushRegistration';
import { normalizeMobileCommit, UNKNOWN_MOBILE_COMMIT } from './buildInfo';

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

/**
 * Generates a strictly redacted mobile connection diagnostic report.
 *
 * Security invariant:
 * - NEVER includes private keys, `relayToken`, `pushSealSecret`, chat content,
 *   or host absolute filesystem paths.
 */
export function buildRedactedMobileDiagnostics(input: MobileDiagnosticReportInput): string {
  const generatedAt = (input.now ?? new Date()).toISOString();
  const payload = {
    schema: 'tidehand.mobile.diagnostics.v1',
    generatedAt,
    app: {
      version: input.appVersion,
      buildNumber: input.buildNumber ?? null,
      gitCommit: normalizeMobileCommit(input.gitCommit) ?? UNKNOWN_MOBILE_COMMIT,
      runtimeVersion: input.runtimeVersion ?? 'unknown',
      otaUpdateId: input.otaUpdateId ?? 'embedded',
      platform: input.platform,
      language: input.language,
    },
    connection: {
      state: input.connectionState.kind,
      route: input.connectionState.kind === 'online' ? input.connectionState.route : 'none',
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
    recentEvents: input.events.slice(0, 10).map((ev) => ({
      at: new Date(ev.at).toISOString(),
      hostId: ev.hostId,
      route: ev.route,
      event: ev.event,
    })),
  };

  return JSON.stringify(payload, null, 2);
}
