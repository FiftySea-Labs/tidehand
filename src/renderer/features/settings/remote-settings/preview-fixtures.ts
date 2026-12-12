import type { AclBotOption, AclFlowOption } from '../PrincipalAclDrawer';
import { OFFICIAL_RELAY_URLS, type RemoteAuditRow, type RemoteDesktopState } from './types';

export function createPreviewAuditRows(): RemoteAuditRow[] {
  const now = Date.now();
  return [
    {
      id: 'audit-1',
      ts: now - 45_000,
      deviceId: 'preview-iphone',
      deviceName: 'iPhone 16 Pro Max',
      route: 'lan',
      event: 'attention.responded',
      action: 'attention.respond',
      summary: 'Attention allow (single-use)',
      outcome: 'ok',
    },
    {
      id: 'audit-2',
      ts: now - 180_000,
      deviceId: 'preview-iphone',
      deviceName: 'iPhone 16 Pro Max',
      route: 'relay',
      event: 'privilege.denied',
      action: 'models.saveConnection',
      summary: 'Blocked disallowed action models.saveConnection',
      outcome: 'denied',
    },
  ];
}

export function createPreviewState(): RemoteDesktopState {
  const now = Date.now();
  return {
    settings: {
      id: 'remote-mobile',
      version: 1,
      enabled: true,
      keepAwakeWhileConnected: false,
      relayMode: 'default',
      relayProxyMode: 'auto',
      pushDeliveryMode: 'auto',
      allowOverlayDirect: true,
      allowPublicIpv6Direct: false,
      customDirectEndpoints: [],
      allowRemotePrivilegeElevation: true,
      hostName: 'Studio MacBook Pro',
      updatedAt: now,
    },
    identity: {
      hostId: 'preview-host-id',
      fingerprint: 'a9f4c2e8b10d',
      hostName: 'Studio MacBook Pro',
    },
    lan: {
      listening: true,
      dualStackIpv6: true,
      port: 49218,
      addresses: ['192.168.1.24'],
      lanHint: '192.168.1.24:49218',
    },
    overlay: {
      enabled: true,
      tailscaleDetected: false,
      easyTierDetected: false,
      publicIpv6Enabled: false,
      publicIpv6Endpoints: [],
      endpoints: [],
      customEndpoints: [],
    },
    relay: {
      mode: 'default',
      env: 'production',
      testEntryEnabled: true,
      url: OFFICIAL_RELAY_URLS.production,
      status: 'online',
      diagnostics: {
        suspectedProxyCut: false,
        proxyTunDetected: false,
        recentUnexpectedDrops: 0,
        recentHandshakeTimeouts: 0,
      },
    },
    keepAwakeActive: false,
    activeConnections: [{ deviceId: 'preview-iphone', route: 'lan' }],
    pendingPairings: [
      {
        requestId: 'preview-req-1',
        source: 'lan',
        deviceId: 'preview-ipad',
        deviceName: 'iPad Pro 13-inch (Studio Mobile Workstation)',
        platform: 'ios',
        verifyCode: '482 917',
        replacesExisting: false,
        createdAt: now - 12_000,
        expiresAt: now + 288_000,
      },
    ],
    devices: [
      {
        id: 'preview-iphone',
        version: 1,
        name: 'iPhone 16 Pro Max — Engineering Personal Device',
        platform: 'ios',
        clientKind: 'mobile',
        principalId: 'owner',
        publicKey: 'preview-key-1',
        authEpoch: 1,
        status: 'active',
        pairedAt: now - 86_400_000 * 3,
        lastSeenAt: now - 15_000,
      },
      {
        id: 'preview-mac-mom',
        version: 1,
        name: "Mom's MacBook Air",
        platform: 'macos',
        clientKind: 'desktop',
        principalId: 'member:preview-mom',
        publicKey: 'preview-key-2',
        authEpoch: 1,
        status: 'active',
        pairedAt: now - 86_400_000 * 9,
        lastSeenAt: now - 3_600_000 * 2,
      },
    ],
    principals: [
      {
        id: 'owner',
        version: 1,
        displayName: 'Owner',
        preset: 'owner',
        bots: { defaultMode: 'chat_shared', grants: {}, canCreateDedicatedBot: true },
        flows: { defaultMode: 'run', grants: {}, canToggleSchedules: true },
        capabilities: {
          approvalAuthority: 'owner_full',
          workspaceBrowseAndDiff: true,
          workspaceApplyUndo: true,
          artifactDownload: true,
          attachmentUpload: true,
          canSelectBotModel: true,
          memoryAccess: 'full',
          allowHostMcpAndCua: true,
        },
        notifications: {
          receiveOwnRunResults: true,
          receiveAuthorizedFlowResults: true,
          receiveApprovals: true,
        },
        createdAt: now - 86_400_000 * 30,
        updatedAt: now - 86_400_000 * 30,
      },
      {
        id: 'member:preview-mom',
        version: 2,
        displayName: 'Mom',
        preset: 'family',
        bots: {
          defaultMode: 'none',
          grants: { 'preview-bot-cooking': 'chat_isolated' },
          canCreateDedicatedBot: false,
        },
        flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
        capabilities: {
          approvalAuthority: 'delegate_to_owner',
          workspaceBrowseAndDiff: false,
          workspaceApplyUndo: false,
          artifactDownload: true,
          attachmentUpload: true,
          canSelectBotModel: false,
          memoryAccess: 'dedicated_only',
          allowHostMcpAndCua: false,
        },
        notifications: {
          receiveOwnRunResults: true,
          receiveAuthorizedFlowResults: false,
          receiveApprovals: false,
        },
        quota: { dailyTokenLimit: 100_000 },
        createdAt: now - 86_400_000 * 9,
        updatedAt: now - 86_400_000 * 2,
      },
    ],
  };
}

export const PREVIEW_BOTS: AclBotOption[] = [
  { id: 'preview-bot-cooking', name: 'Family Cooking Guide', permissionPolicy: 'ask' },
  { id: 'preview-bot-code', name: 'Code Reviewer', workspacePath: '/Users/demo/project', permissionPolicy: 'trusted' },
];

export const PREVIEW_FLOWS: AclFlowOption[] = [
  { id: 'preview-flow-weather', name: 'Morning Weather Brief' },
  { id: 'preview-flow-backup', name: 'Nightly Repo Audit' },
];
