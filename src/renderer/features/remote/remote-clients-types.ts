import type { ConnectionState, EffectiveAclView, TransportMode } from '@tidehand/remote-protocol';

export type RemoteStartupTarget = { mode: 'local' } | { mode: 'last_used' } | { mode: 'host'; hostId: string };

export interface RemoteHostPublicEntry {
  hostId: string;
  alias: string;
  hostName: string;
  fingerprint: string;
  relayUrl: string;
  lanHint?: string;
  dynamicLanHint?: string;
  activeEndpoint?: string;
  pairedAt: number;
  lastConnectedAt?: number;
  directoryRevision?: number;
  connectionState: ConnectionState;
  route?: TransportMode;
  subscriptionMode: 'full' | 'presence' | 'disconnected';
  pendingAttentionCount: number;
  effectiveAcl?: EffectiveAclView;
  capabilities?: string[];
  hostVersion?: string;
  hostCommit?: string;
}

export interface PendingDesktopPairingView {
  pairId: string;
  hostName: string;
  verifyCode: string;
  status: 'submitting' | 'awaiting_approval';
}

export interface DiscoveredLanHostView {
  instanceName: string;
  fingerprint: string;
  lanHint: string;
  alreadyPairedHostId?: string;
}

export interface RemoteClientsPublicState {
  activeHostId: string | 'local';
  startupTarget: RemoteStartupTarget;
  hosts: RemoteHostPublicEntry[];
  discoveredLanHosts: DiscoveredLanHostView[];
  pendingPairing?: PendingDesktopPairingView;
  lastRevokedHostId?: string;
}

export function createPreviewRemoteClientsState(mode: 'empty' | 'multi' | 'offline'): RemoteClientsPublicState {
  const now = Date.now();
  if (mode === 'empty') {
    return {
      activeHostId: 'local',
      startupTarget: { mode: 'local' },
      hosts: [],
      discoveredLanHosts: [
        {
          instanceName: 'th-a9f4c2e8b10d',
          fingerprint: 'a9f4c2e8b10d',
          lanHint: '192.168.1.24:49218',
        },
      ],
    };
  }
  return {
    activeHostId: 'preview-host-mini',
    startupTarget: { mode: 'host', hostId: 'preview-host-mini' },
    hosts: [
      {
        hostId: 'preview-host-mini',
        alias: 'Study Mac mini (Main Workspace Host)',
        hostName: 'Study Mac mini',
        fingerprint: 'a9f4c2e8b10d',
        relayUrl: 'https://relay.tidehand.app',
        lanHint: '192.168.1.24:49218',
        dynamicLanHint: '192.168.1.24:49218',
        pairedAt: now - 86_400_000 * 4,
        lastConnectedAt: now - 5_000,
        connectionState:
          mode === 'offline'
            ? { kind: 'reconnecting', attempt: 2, nextRetryAt: now + 3_000 }
            : { kind: 'online', route: 'lan', connectedAt: now - 120_000 },
        route: mode === 'offline' ? undefined : 'lan',
        subscriptionMode: mode === 'offline' ? 'disconnected' : 'full',
        pendingAttentionCount: 0,
        hostVersion: '0.1.0',
        hostCommit: '5a08aab',
        effectiveAcl: {
          principalId: 'member:preview-mom',
          displayName: 'Mom',
          preset: 'family',
          isOwner: false,
          aclVersion: 2,
          botModes: { 'preview-bot-1': 'chat_isolated' },
          flowModes: {},
          capabilities: {
            canApproveTools: 'delegate_to_owner',
            workspaceBrowseAndDiff: false,
            workspaceApplyUndo: false,
            artifactDownload: true,
            attachmentUpload: true,
            canSelectBotModel: false,
            canToggleSchedules: false,
          },
        },
      },
      {
        hostId: 'preview-host-office',
        alias: 'Office MacBook Pro',
        hostName: 'Office MacBook Pro',
        fingerprint: '7d21f08b91ee',
        relayUrl: 'https://relay.tidehand.app',
        pairedAt: now - 86_400_000 * 12,
        lastConnectedAt: now - 30_000,
        connectionState: { kind: 'online', route: 'relay', connectedAt: now - 300_000 },
        route: 'relay',
        subscriptionMode: 'presence',
        pendingAttentionCount: 2,
        hostVersion: '0.1.0',
        hostCommit: '1697e1a',
        effectiveAcl: {
          principalId: 'owner',
          displayName: 'Owner',
          preset: 'owner',
          isOwner: true,
          aclVersion: 1,
          botModes: {},
          flowModes: {},
          capabilities: {
            canApproveTools: 'full',
            workspaceBrowseAndDiff: true,
            workspaceApplyUndo: true,
            artifactDownload: true,
            attachmentUpload: true,
            canSelectBotModel: true,
            canToggleSchedules: true,
          },
        },
      },
    ],
    discoveredLanHosts: [
      {
        instanceName: 'th-a9f4c2e8b10d',
        fingerprint: 'a9f4c2e8b10d',
        lanHint: '192.168.1.24:49218',
        alreadyPairedHostId: 'preview-host-mini',
      },
      {
        instanceName: 'th-c409ee71a02b',
        fingerprint: 'c409ee71a02b',
        lanHint: '192.168.1.88:50142',
      },
    ],
  };
}
