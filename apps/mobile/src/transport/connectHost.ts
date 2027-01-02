import {
  ATTACHMENT_PREVIEW_CAPABILITY,
  HOST_UPDATE_CAPABILITY,
  HTML_PREVIEW_V2_CAPABILITY,
  MEMORY_OPT_OUT_CAPABILITY,
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  MODEL_PICKER_PREFS_CAPABILITY,
  PROJECT_IMPORT_LIFECYCLE_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  SCHEDULE_ARCHIVE_CAPABILITY,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  SCHEDULE_END_TIME_CAPABILITY,
  SESSIONS_HUB_CAPABILITY,
  SETTINGS_OVERVIEW_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  type MobileNetworkKind,
} from '@tidehand/remote-protocol';
import { portableCompressionProvider } from '@tidehand/remote-protocol/noble';
import {
  connectPairedHost as connectSharedPairedHost,
  type ConnectedHostSession,
  type RelayStandbyHandle,
  type WebSocketFactory,
} from '@tidehand/remote-client';
import { mobileCryptoProvider } from './mobileCrypto';
import { createMobileWebSocketFactory } from './pinnedTransport';
import type { PairedHostCredential } from './secureStore';

export type { ConnectedHostSession, RelayStandbyHandle };

/**
 * Authoritative list of protocol capabilities advertised by the TideHand mobile client.
 * Kept as a single source of truth so both initial connections and silent Relay->LAN
 * upgrades negotiate the same allowlisted actions without omitting newly added features.
 */
export const MOBILE_REMOTE_CAPABILITIES = [
  'diff-v1',
  'push-seal-v1',
  'voice-host-stt-v1',
  'sync-v1',
  'compress-v1',
  'no-redundant-ack-v1',
  'delta-sync-v1',
  'bot-groups-v1',
  'flow-groups-v1',
  'group-chat-v1',
  'projects-v1',
  'projects-v2',
  'projects-v3',
  'projects-v4',
  'projects-v5',
  'projects-v6',
  'projects-v7',
  'projects-v8',
  'projects-v9',
  'projects-v10',
  PROJECT_IMPORT_LIFECYCLE_CAPABILITY,
  'project-snippets-v1',
  'project-snippets-v2',
  'project-selection-v1',
  'project-reading-handoff-v1',
  'project-write-receipts-v1',
  'mobile-manage-v1',
  'subagent-worktree-v1',
  'attachment-download-v1',
  ATTACHMENT_PREVIEW_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  'search-v1',
  'usage-v1',
  'capabilities-manage-v1',
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  'composer-ux-v1',
  'library-v1',
  'proactive-v1',
  'proactive-presence-v1',
  'webhook-remote-v1',
  'memory-lifecycle-v1',
  MEMORY_OPT_OUT_CAPABILITY,
  'unified-inbox-v1',
  SESSIONS_HUB_CAPABILITY,
  SETTINGS_OVERVIEW_CAPABILITY,
  'onboarding-v1',
  'device-oauth-v1',
  HOST_UPDATE_CAPABILITY,
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  SCHEDULE_END_TIME_CAPABILITY,
  SCHEDULE_ARCHIVE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  HTML_PREVIEW_V2_CAPABILITY,
  MODEL_PICKER_PREFS_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
] as const;

export interface ConnectPairedHostOptions {
  cred: PairedHostCredential;
  dynamicLanHint?: string;
  dynamicLanHints?: readonly string[];
  dynamicOverlayHints?: readonly string[];
  filterOverlayHint?: (hint: string) => boolean;
  networkKind: MobileNetworkKind;
  appVersion?: string;
  capabilities?: readonly string[];
  lanTimeoutMs?: number;
  lanHeadStartMs?: number;
  overlayTimeoutMs?: number;
  overlayHeadStartMs?: number;
  relayConnectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  overallTimeoutMs?: number;
  signal?: AbortSignal;
  forceLanOnly?: boolean;
  forceOverlayOnly?: boolean;
  createSocket?: WebSocketFactory;
  onRetryAfter?: (delayMs: number) => void;
  onHostOfflineStandby?: (standby: RelayStandbyHandle) => void;
  onRpcTimeout?: (info: { action: string; id: string }) => void;
  onClosed?: (code: number, reason: string) => void;
}

export type ConnectTelemetryOutcome = {
  route: 'lan' | 'overlay' | 'relay' | 'none';
  outcome: 'connected' | 'failed';
  isReconnect: boolean;
  totalMs: number;
  networkKind?: string;
  error?: unknown;
};

let connectTelemetryReporter: ((outcome: ConnectTelemetryOutcome) => void) | undefined;

/**
 * Registers an optional runtime telemetry hook without introducing React Native
 * or Expo native imports into this portable transport module.
 */
export function registerConnectTelemetryReporter(fn: ((outcome: ConnectTelemetryOutcome) => void) | undefined): void {
  connectTelemetryReporter = fn;
}

const connectedHostsSeen = new Set<string>();

/**
 * Mobile thin wrapper over `@tidehand/remote-client` Happy Eyeballs + M05 E2EE handshake (M02 / M05 / M19).
 */
export async function connectPairedHost(options: ConnectPairedHostOptions): Promise<ConnectedHostSession> {
  const startedAt = Date.now();
  const isReconnect = connectedHostsSeen.has(options.cred.hostId);
  try {
    const session = await connectSharedPairedHost({
      crypto: mobileCryptoProvider,
      compression: portableCompressionProvider,
      cred: options.cred,
      dynamicLanHint: options.dynamicLanHint,
      dynamicLanHints: options.dynamicLanHints,
      dynamicOverlayHints: options.dynamicOverlayHints,
      filterOverlayHint: options.filterOverlayHint,
      networkKind: options.networkKind,
      appVersion: options.appVersion,
      capabilities: options.capabilities ?? MOBILE_REMOTE_CAPABILITIES,
      lanTimeoutMs: options.lanTimeoutMs,
      lanHeadStartMs: options.lanHeadStartMs,
      overlayTimeoutMs: options.overlayTimeoutMs,
      overlayHeadStartMs: options.overlayHeadStartMs,
      relayConnectTimeoutMs: options.relayConnectTimeoutMs,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      overallTimeoutMs: options.overallTimeoutMs,
      signal: options.signal,
      forceLanOnly: options.forceLanOnly,
      forceOverlayOnly: options.forceOverlayOnly,
      createSocket: options.createSocket ?? createMobileWebSocketFactory(),
      onRetryAfter: options.onRetryAfter,
      onHostOfflineStandby: options.onHostOfflineStandby,
      onRpcTimeout: options.onRpcTimeout,
      onClosed: options.onClosed,
    });
    connectedHostsSeen.add(options.cred.hostId);
    connectTelemetryReporter?.({
      route: session.route,
      outcome: 'connected',
      isReconnect,
      totalMs: Date.now() - startedAt,
      networkKind: options.networkKind,
    });
    return session;
  } catch (error) {
    connectTelemetryReporter?.({
      route: 'none',
      outcome: 'failed',
      isReconnect,
      totalMs: Date.now() - startedAt,
      networkKind: options.networkKind,
      error,
    });
    throw error;
  }
}
