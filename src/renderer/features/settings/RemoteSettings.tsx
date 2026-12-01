import QRCode from 'qrcode';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { BotGrantMode, PrincipalRolePreset } from '@tidehand/remote-protocol';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchField, timestamp } from '../../ui/live';
import {
  PrincipalAclDrawer,
  type AclBotOption,
  type AclGroupChatOption,
  type AclFlowOption,
  type PrincipalAclPolicyView,
  type PrincipalSavePayload,
} from './PrincipalAclDrawer';
import { ConnectRemoteHostModal } from '../remote/ConnectRemoteHostModal';
import {
  createPreviewRemoteClientsState,
  type RemoteClientsPublicState,
  type RemoteHostPublicEntry,
  type RemoteStartupTarget,
} from '../remote/remote-clients-types';

type RelayMode = 'default' | 'custom' | 'lan_only';
type RelayProxyMode = 'auto' | 'direct' | 'system';
type PushDeliveryMode = 'auto' | 'official_blind_proxy' | 'disabled';
type PushNotificationLevel = 'needs_me' | 'all' | 'off';
type RelayEnvironment = 'production' | 'staging';

const OFFICIAL_RELAY_URLS: Record<RelayEnvironment, string> = {
  production: 'https://relay.tidehand.app',
  staging: 'https://relay-staging.tidehand.app',
};

interface RemoteSettingsRecord {
  id: string;
  version: number;
  enabled: boolean;
  keepAwakeWhileConnected: boolean;
  relayMode: RelayMode;
  relayProxyMode?: RelayProxyMode;
  pushDeliveryMode?: PushDeliveryMode;
  pushNotificationLevel?: PushNotificationLevel;
  relayEnv?: RelayEnvironment;
  customRelayUrl?: string;
  allowOverlayDirect?: boolean;
  customDirectEndpoints?: string[];
  hostName?: string;
  updatedAt: number;
}

interface RemoteDeviceView {
  id: string;
  version: number;
  name: string;
  reportedModel?: string;
  platform: 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
  clientKind?: 'mobile' | 'desktop';
  principalId: string;
  appVersion?: string;
  publicKey: string;
  authEpoch: number;
  status: 'active' | 'disabled' | 'revoked';
  pairedAt: number;
  lastSeenAt?: number;
}

interface PendingPairingView {
  requestId: string;
  source: 'relay' | 'lan';
  deviceId: string;
  deviceName: string;
  platform: string;
  verifyCode: string;
  replacesExisting: boolean;
  createdAt: number;
  expiresAt: number;
}

interface RemoteDesktopState {
  settings: RemoteSettingsRecord;
  identity: {
    hostId: string;
    fingerprint: string;
    hostName: string;
  };
  lan: {
    listening: boolean;
    port?: number;
    addresses: string[];
    lanHint?: string;
  };
  overlay?: {
    enabled: boolean;
    tailscaleDetected: boolean;
    tailscaleDnsName?: string;
    endpoints: string[];
    customEndpoints: string[];
  };
  relay: {
    mode: RelayMode;
    proxyMode?: RelayProxyMode;
    env: RelayEnvironment;
    testEntryEnabled: boolean;
    url: string;
    status: 'stopped' | 'connecting' | 'online' | 'error';
    errorCode?: string;
    diagnostics?: {
      suspectedProxyCut: boolean;
      proxyTunDetected: boolean;
      periodicCutIntervalSec?: number;
      recentUnexpectedDrops: number;
      recentHandshakeTimeouts: number;
      lastDropAt?: number;
      lastDropUptimeSec?: number;
      lastDropCode?: number;
    };
    localRelay?: {
      running: boolean;
      port?: number;
      httpUrl?: string;
      wsUrl?: string;
    };
  };
  keepAwakeActive: boolean;
  activeConnections: Array<{ deviceId: string; route: 'lan' | 'overlay' | 'relay' }>;
  pendingPairings: PendingPairingView[];
  devices: RemoteDeviceView[];
  principals: PrincipalAclPolicyView[];
}

interface PairingRoleDraft {
  role: 'owner' | 'family' | 'viewer';
  targetPrincipalId: string; // existing member id or '__new__'
  newMemberName: string;
  grantedBotIds: string[];
}

interface ActiveQrModal {
  codeId: string;
  pairUri: string;
  qrSvg: string;
  expiresAt: number;
  openedAt: number;
  initialPendingIds: string[];
}

interface RemoteAuditRow {
  id: string;
  ts: number;
  deviceId: string;
  deviceName: string;
  route?: 'lan' | 'overlay' | 'relay';
  event: string;
  action?: string;
  summary: string;
  outcome: 'ok' | 'denied' | 'error';
}

function createPreviewAuditRows(): RemoteAuditRow[] {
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

function createPreviewState(): RemoteDesktopState {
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
      customDirectEndpoints: [],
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
      port: 49218,
      addresses: ['192.168.1.24'],
      lanHint: '192.168.1.24:49218',
    },
    overlay: {
      enabled: true,
      tailscaleDetected: false,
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

const PREVIEW_BOTS: AclBotOption[] = [
  { id: 'preview-bot-cooking', name: 'Family Cooking Guide', permissionPolicy: 'ask' },
  { id: 'preview-bot-code', name: 'Code Reviewer', workspacePath: '/Users/demo/project', permissionPolicy: 'trusted' },
];

const PREVIEW_FLOWS: AclFlowOption[] = [
  { id: 'preview-flow-weather', name: 'Morning Weather Brief' },
  { id: 'preview-flow-backup', name: 'Nightly Repo Audit' },
];

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function RemoteSettings(props: { desktop?: boolean }) {
  const { t, tr, language } = usePreferences();
  const locale = () => (language() === 'zh-CN' ? 'zh-CN' : 'en-US');
  const query = props.desktop ? createHostQuery<RemoteDesktopState>('remote.getState', () => ({}), true) : undefined;
  const auditQuery = props.desktop
    ? createHostQuery<RemoteAuditRow[]>('remote.listAuditLogs', () => ({ limit: 20 }), true)
    : undefined;
  const botsQuery = props.desktop ? createHostQuery<AclBotOption[]>('bots.list', () => ({}), true) : undefined;
  const groupChatsQuery = props.desktop
    ? createHostQuery<AclGroupChatOption[]>('groupChats.list', () => ({}), true)
    : undefined;
  const flowsQuery = props.desktop ? createHostQuery<AclFlowOption[]>('flows.list', () => ({}), true) : undefined;
  const remoteClientsQuery = props.desktop
    ? createHostQuery<RemoteClientsPublicState>('remoteClients.getState', () => ({}), true)
    : undefined;
  const [previewState, setPreviewState] = createSignal<RemoteDesktopState>(createPreviewState());
  const [previewClientState, setPreviewClientState] = createSignal<RemoteClientsPublicState>(
    createPreviewRemoteClientsState('multi'),
  );
  const [connectHostOpen, setConnectHostOpen] = createSignal(false);
  const [renamingRemoteHostId, setRenamingRemoteHostId] = createSignal<string | undefined>();
  const [renameRemoteHostDraft, setRenameRemoteHostDraft] = createSignal('');
  const [confirmRemoveRemoteHostId, setConfirmRemoveRemoteHostId] = createSignal<string | undefined>();
  const [showAuditLog, setShowAuditLog] = createSignal(false);
  const [aclDrawerDeviceId, setAclDrawerDeviceId] = createSignal<string | undefined>();
  const [pairingDrafts, setPairingDrafts] = createSignal<Record<string, PairingRoleDraft>>({});
  const action = createHostAction();

  const state = () => (props.desktop ? query?.data() : previewState());
  const clientState = () => (props.desktop ? remoteClientsQuery?.data() : previewClientState());
  const auditRows = () => (props.desktop ? (auditQuery?.data() ?? []) : createPreviewAuditRows());
  const availableBots = () => (props.desktop ? (botsQuery?.data() ?? []) : PREVIEW_BOTS);
  const availableGroupChats = () => (props.desktop ? (groupChatsQuery?.data() ?? []) : []);
  const availableFlows = () => (props.desktop ? (flowsQuery?.data() ?? []) : PREVIEW_FLOWS);
  const principalsById = createMemo(() => {
    const map = new Map<string, PrincipalAclPolicyView>();
    for (const p of state()?.principals ?? []) map.set(p.id, p);
    return map;
  });
  const familyPrincipals = createMemo(() => (state()?.principals ?? []).filter((p) => p.id !== 'owner'));

  function getPairingDraft(requestId: string): PairingRoleDraft {
    return (
      pairingDrafts()[requestId] ?? {
        role: 'owner',
        targetPrincipalId: '__new__',
        newMemberName: '',
        grantedBotIds: [],
      }
    );
  }

  function updatePairingDraft(requestId: string, patch: Partial<PairingRoleDraft>) {
    setPairingDrafts((prev) => ({
      ...prev,
      [requestId]: { ...getPairingDraft(requestId), ...patch },
    }));
  }

  function togglePairingBot(requestId: string, botId: string) {
    const current = getPairingDraft(requestId);
    const exists = current.grantedBotIds.includes(botId);
    updatePairingDraft(requestId, {
      grantedBotIds: exists ? current.grantedBotIds.filter((id) => id !== botId) : [...current.grantedBotIds, botId],
    });
  }

  function describeDevicePrincipal(device: RemoteDeviceView): string {
    const policy = principalsById().get(device.principalId);
    if (!policy || policy.id === 'owner') return tr('Owner', '本人设备');
    const roleLabel =
      policy.preset === 'viewer'
        ? tr('Read-only', '只读')
        : policy.preset === 'custom'
          ? tr('Custom', '自定义')
          : tr('Family', '家人共享');
    const botCount = Object.values(policy.bots.grants).filter((m) => m !== 'none').length;
    return tr(
      `${policy.displayName} · ${roleLabel} · ${botCount} BOT`,
      `${policy.displayName} · ${roleLabel} · ${botCount} 个 BOT`,
    );
  }

  const [hostNameDraft, setHostNameDraft] = createSignal('');
  const [hostNameDirty, setHostNameDirty] = createSignal(false);
  const [relayModeDraft, setRelayModeDraft] = createSignal<RelayMode | undefined>();
  const [customRelayDraft, setCustomRelayDraft] = createSignal('');
  const [customDirectDraft, setCustomDirectDraft] = createSignal('');
  const [customDirectDirty, setCustomDirectDirty] = createSignal(false);
  const [directFeedback, setDirectFeedback] = createSignal<{ ok: boolean; text: string } | undefined>();
  const [probeFeedback, setProbeFeedback] = createSignal<{ ok: boolean; text: string } | undefined>();
  const [envProbeFeedback, setEnvProbeFeedback] = createSignal<{ ok: boolean; text: string } | undefined>();
  const [qrModal, setQrModal] = createSignal<ActiveQrModal | undefined>();
  const [copiedLink, setCopiedLink] = createSignal(false);
  const [nowTick, setNowTick] = createSignal(Date.now());
  const [renamingId, setRenamingId] = createSignal<string | undefined>();
  const [renameDraft, setRenameDraft] = createSignal('');
  const [confirmRevokeId, setConfirmRevokeId] = createSignal<string | undefined>();

  createEffect(
    () => state()?.identity.hostName,
    (name) => {
      if (name && !hostNameDirty()) {
        setHostNameDraft(name);
      }
    },
  );

  createEffect(
    () => state()?.settings.customRelayUrl,
    (url) => {
      if (url && !customRelayDraft()) setCustomRelayDraft(url);
    },
  );

  createEffect(
    () => (state()?.settings.customDirectEndpoints ?? []).join(', '),
    (joined) => {
      if (!customDirectDirty()) {
        setCustomDirectDraft(joined);
      }
    },
  );

  createEffect(
    () => Boolean(qrModal()),
    (open) => {
      if (!open) return;
      setNowTick(Date.now());
      const timer = setInterval(() => setNowTick(Date.now()), 1000);
      return () => clearInterval(timer);
    },
  );

  const activeRouteByDevice = createMemo(() => {
    const map = new Map<string, 'lan' | 'overlay' | 'relay'>();
    for (const conn of state()?.activeConnections ?? []) {
      map.set(conn.deviceId, conn.route);
    }
    return map;
  });

  const statusBadge = createMemo(() => {
    const current = state();
    if (!current || !current.settings.enabled) {
      return { tone: 'paused', chip: '', label: tr('Paused', '已暂停') };
    }
    if (current.relay.status === 'online') {
      return { tone: 'active', chip: 'passed', label: tr('Encrypted relay online', '加密中继在线') };
    }
    if (current.lan.listening) {
      return { tone: 'active', chip: 'passed', label: tr('LAN ready', '局域网就绪') };
    }
    if (current.relay.status === 'error') {
      return { tone: 'warn', chip: 'warn', label: tr('Relay error', '中继异常') };
    }
    return { tone: '', chip: '', label: tr('Connecting', '连接中') };
  });

  async function toggleEnabled(enabled: boolean) {
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, enabled },
        lan: { ...prev.lan, listening: enabled },
        relay: { ...prev.relay, status: enabled ? 'online' : 'stopped' },
        activeConnections: enabled ? prev.activeConnections : [],
        keepAwakeActive: enabled && prev.settings.keepAwakeWhileConnected && prev.activeConnections.length > 0,
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setEnabled', { enabled, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function toggleKeepAwake(enabled: boolean) {
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, keepAwakeWhileConnected: enabled },
        keepAwakeActive: enabled && prev.settings.enabled && prev.activeConnections.length > 0,
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setKeepAwake', { enabled, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function changeRelayMode(relayMode: RelayMode, explicitUrl?: string) {
    setRelayModeDraft(relayMode);
    setProbeFeedback(undefined);
    const customUrl = (explicitUrl ?? customRelayDraft()).trim();
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          relayMode,
          ...(relayMode === 'custom' && customUrl ? { customRelayUrl: customUrl } : {}),
        },
        relay: {
          ...prev.relay,
          mode: relayMode,
          url: relayMode === 'custom' && customUrl ? customUrl : prev.relay.url,
          status: relayMode === 'lan_only' ? 'stopped' : prev.settings.enabled ? 'online' : 'stopped',
        },
      }));
      return;
    }
    if (relayMode === 'custom' && !customUrl) return;
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setRelayMode', {
          relayMode,
          ...(relayMode === 'custom' ? { customRelayUrl: customUrl } : {}),
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => {
        setRelayModeDraft(undefined);
        refreshHostViews();
      },
    );
  }

  async function changeRelayProxyMode(relayProxyMode: RelayProxyMode) {
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, relayProxyMode },
        relay: { ...prev.relay, proxyMode: relayProxyMode },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setRelayProxyMode', {
          relayProxyMode,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  const [testPushFeedback, setTestPushFeedback] = createSignal<{ ok: boolean; text: string } | undefined>();

  async function changePushNotificationLevel(nextLevel: PushNotificationLevel) {
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, pushNotificationLevel: nextLevel },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setPushNotificationLevel', {
          pushNotificationLevel: nextLevel,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function sendTestMobilePush() {
    setTestPushFeedback(undefined);
    if (!props.desktop) {
      setTestPushFeedback({
        ok: true,
        text: tr('Preview mode: test push simulated.', '预览模式：已模拟发送测试推送。'),
      });
      return;
    }
    await action.execute(async () => {
      const res = await invoke<{
        attempted: number;
        sent: number;
        forwarded: number;
        results: Array<{
          deviceId: string;
          platform: string;
          ok: boolean;
          forwarded: boolean;
          outcome?: string;
          error?: string;
        }>;
      }>('remote.testPush', {});
      if (res.attempted === 0) {
        setTestPushFeedback({
          ok: false,
          text: tr(
            'No mobile device has registered a push token yet. Open the TideHand mobile app and connect once first.',
            '尚未检测到已注册推送令牌的手机设备；请先在手机 App 连入本机一次并允许通知权限。',
          ),
        });
      } else if (res.forwarded > 0) {
        setTestPushFeedback({
          ok: true,
          text: tr(
            `Test push forwarded to ${res.forwarded}/${res.attempted} device(s).`,
            `测试推送已投递至 ${res.forwarded}/${res.attempted} 台设备。`,
          ),
        });
      } else {
        const first = res.results[0];
        const reason = first?.error || first?.outcome || 'not_forwarded';
        setTestPushFeedback({
          ok: false,
          text: tr(
            `Push gateway did not forward to APNs/FCM (${reason}). Check network/proxy or push gateway credentials.`,
            `推送网关未成功转发至 APNs/FCM（原因：${reason}），请检查本机网络/代理或推送网关配置。`,
          ),
        });
      }
      return res;
    });
  }

  async function toggleCustomBlindPush(enabled: boolean) {
    const nextMode: PushDeliveryMode = enabled ? 'auto' : 'disabled';
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, pushDeliveryMode: nextMode },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setPushDeliveryMode', {
          pushDeliveryMode: nextMode,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function toggleOverlayDirect(enabled: boolean) {
    setDirectFeedback(undefined);
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, allowOverlayDirect: enabled },
        overlay: {
          enabled,
          tailscaleDetected: prev.overlay?.tailscaleDetected ?? false,
          tailscaleDnsName: prev.overlay?.tailscaleDnsName,
          endpoints: enabled ? (prev.overlay?.customEndpoints ?? []) : [],
          customEndpoints: prev.overlay?.customEndpoints ?? [],
        },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setDirectAccess', {
          allowOverlayDirect: enabled,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function saveCustomDirectEndpoints() {
    setDirectFeedback(undefined);
    const items = customDirectDraft()
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, customDirectEndpoints: items },
        overlay: {
          enabled: prev.settings.allowOverlayDirect !== false,
          tailscaleDetected: prev.overlay?.tailscaleDetected ?? false,
          tailscaleDnsName: prev.overlay?.tailscaleDnsName,
          endpoints: prev.settings.allowOverlayDirect !== false ? items : [],
          customEndpoints: items,
        },
      }));
      setCustomDirectDirty(false);
      setDirectFeedback({ ok: true, text: tr('Saved', '已保存') });
      return;
    }
    const version = state()?.settings.version;
    try {
      await invoke('remote.setDirectAccess', {
        customDirectEndpoints: items,
        ...(version !== undefined ? { expectedVersion: version } : {}),
      });
      setCustomDirectDirty(false);
      setDirectFeedback({ ok: true, text: tr('Direct endpoints saved', '直连地址已保存') });
      refreshHostViews();
    } catch {
      setDirectFeedback({
        ok: false,
        text: tr(
          'Invalid endpoint format. Use host:port (e.g. mac.tail.ts.net:49218) or wss:// URL.',
          '地址格式无效，请使用 host:port（如 mac.tail.ts.net:49218）或 wss:// 地址。',
        ),
      });
    }
  }

  async function probeCustomRelay() {
    const url = customRelayDraft().trim();
    if (!url) return;
    if (!props.desktop) {
      setProbeFeedback({ ok: true, text: tr('Reachable · Protocol v1 · 18 ms', '连通正常 · 协议 v1 · 18 ms') });
      return;
    }
    try {
      const res = await invoke<{
        ok: boolean;
        protocolVersion: number;
        latencyMs: number;
        upgradeRecommended?: boolean;
        missingRecommendedCapabilities?: string[];
      }>('remote.probeRelay', { url });
      if (res.upgradeRecommended) {
        const missing = (res.missingRecommendedCapabilities ?? []).join(', ');
        setProbeFeedback({
          ok: true,
          text: tr(
            `Reachable · v${res.protocolVersion} · ${res.latencyMs} ms · Relay upgrade recommended (${missing || 'older build'})`,
            `连通正常 · 协议 v${res.protocolVersion} · ${res.latencyMs} ms · 建议升级自建中继（docker compose pull && up -d）`,
          ),
        });
      } else {
        setProbeFeedback({
          ok: true,
          text: tr(
            `Reachable · Protocol v${res.protocolVersion} · ${res.latencyMs} ms`,
            `连通正常 · 协议 v${res.protocolVersion} · ${res.latencyMs} ms`,
          ),
        });
      }
    } catch {
      setProbeFeedback({
        ok: false,
        text: tr('Cannot reach relay /v1/info (HTTPS required)', '无法连通中继 /v1/info，请检查 HTTPS 证书与地址'),
      });
    }
  }

  async function changeRelayEnv(relayEnv: RelayEnvironment) {
    setEnvProbeFeedback(undefined);
    setRelayModeDraft(undefined);
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, relayMode: 'default', relayEnv },
        relay: {
          ...prev.relay,
          mode: 'default',
          env: relayEnv,
          url: OFFICIAL_RELAY_URLS[relayEnv],
          status: prev.settings.enabled ? 'online' : 'stopped',
        },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setRelayEnv', { relayEnv, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function probeActiveOfficialEnv(env: RelayEnvironment) {
    const url = OFFICIAL_RELAY_URLS[env];
    if (!props.desktop) {
      setEnvProbeFeedback({ ok: true, text: tr(`Reachable · v1 · 24 ms (${url})`, `连通正常 · v1 · 24 ms (${url})`) });
      return;
    }
    try {
      const res = await invoke<{ ok: boolean; protocolVersion: number; latencyMs: number }>('remote.probeRelay', {
        url,
      });
      setEnvProbeFeedback({
        ok: true,
        text: tr(
          `Reachable · v${res.protocolVersion} · ${res.latencyMs} ms`,
          `连通正常 · v${res.protocolVersion} · ${res.latencyMs} ms`,
        ),
      });
    } catch {
      setEnvProbeFeedback({
        ok: false,
        text: tr(`Cannot reach ${url}/v1/info`, `无法连通 ${url}/v1/info`),
      });
    }
  }

  async function toggleLocalRelay(enabled: boolean) {
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        relay: {
          ...prev.relay,
          localRelay: enabled
            ? { running: true, port: 49320, httpUrl: 'http://127.0.0.1:49320', wsUrl: 'ws://127.0.0.1:49320/v1/ws' }
            : { running: false },
        },
      }));
      return;
    }
    await action.execute(
      () => invoke(enabled ? 'remote.startLocalRelay' : 'remote.stopLocalRelay', {}),
      () => refreshHostViews(),
    );
  }

  async function saveHostName() {
    const trimmed = hostNameDraft().trim();
    if (!trimmed) return;
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, hostName: trimmed },
        identity: { ...prev.identity, hostName: trimmed },
      }));
      setHostNameDirty(false);
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setHostName', {
          hostName: trimmed,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => {
        setHostNameDirty(false);
        refreshHostViews();
      },
    );
  }

  async function openQrPairing() {
    setCopiedLink(false);
    const existingPendingIds = (state()?.pendingPairings ?? []).map((p) => p.requestId);
    const openedAt = Date.now();
    if (!props.desktop) {
      const pairUri =
        'tidehand://pair?v=1&h=preview-host-id&pk=preview-pub&r=https%3A%2F%2Frelay.tidehand.app&jc=preview-join&ps=preview-secret&lan=192.168.1.24%3A49218';
      const qrSvg = await QRCode.toString(pairUri, { type: 'svg', errorCorrectionLevel: 'M', margin: 0 });
      setQrModal({
        codeId: 'preview-qr',
        pairUri,
        qrSvg,
        expiresAt: openedAt + 5 * 60 * 1000,
        openedAt,
        initialPendingIds: existingPendingIds,
      });
      return;
    }
    await action.execute(
      () => invoke<Omit<ActiveQrModal, 'openedAt' | 'initialPendingIds'>>('remote.startPairing', {}),
      (res) =>
        setQrModal({
          ...(res as Omit<ActiveQrModal, 'openedAt' | 'initialPendingIds'>),
          openedAt,
          initialPendingIds: existingPendingIds,
        }),
    );
  }

  const modalPendingPairing = createMemo(() => {
    const modal = qrModal();
    if (!modal) return undefined;
    const list = state()?.pendingPairings ?? [];
    // Prefer a freshly arrived pairing request created after the QR modal opened.
    const arrived = list.find(
      (p) => !modal.initialPendingIds.includes(p.requestId) || p.createdAt >= modal.openedAt - 5_000,
    );
    return arrived;
  });

  async function closeQrPairing(skipCancel = false) {
    const current = qrModal();
    const hasArrivedRequest = Boolean(modalPendingPairing());
    setQrModal(undefined);
    setCopiedLink(false);
    if (props.desktop && current && !skipCancel && !hasArrivedRequest) {
      await invoke('remote.cancelPairing', { codeId: current.codeId }).catch(() => {});
    }
  }

  async function copyPairingLink() {
    const uri = qrModal()?.pairUri;
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedLink(true);
    } catch {
      setCopiedLink(false);
    }
  }

  async function decidePairing(requestId: string, approve: boolean) {
    const draft = getPairingDraft(requestId);
    if (!props.desktop) {
      setPreviewState((prev) => {
        const req = prev.pendingPairings.find((p) => p.requestId === requestId);
        const remaining = prev.pendingPairings.filter((p) => p.requestId !== requestId);
        if (!approve || !req) return { ...prev, pendingPairings: remaining };
        let assignedPrincipalId = 'owner';
        let nextPrincipals = prev.principals;
        if (draft.role !== 'owner') {
          if (draft.targetPrincipalId !== '__new__') {
            assignedPrincipalId = draft.targetPrincipalId;
          } else {
            const newId = `member:preview-${Date.now()}`;
            assignedPrincipalId = newId;
            const mode: BotGrantMode = draft.role === 'viewer' ? 'read_only' : 'chat_isolated';
            const grants: Record<string, BotGrantMode> = {};
            for (const botId of draft.grantedBotIds) grants[botId] = mode;
            const created: PrincipalAclPolicyView = {
              id: newId,
              version: 1,
              displayName: draft.newMemberName.trim() || req.deviceName,
              preset: draft.role,
              bots: { defaultMode: 'none', grants, canCreateDedicatedBot: false },
              flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
              capabilities: {
                approvalAuthority: draft.role === 'viewer' ? 'none' : 'delegate_to_owner',
                workspaceBrowseAndDiff: false,
                workspaceApplyUndo: false,
                artifactDownload: true,
                attachmentUpload: draft.role !== 'viewer',
                canSelectBotModel: false,
                memoryAccess: draft.role === 'viewer' ? 'none' : 'dedicated_only',
                allowHostMcpAndCua: false,
              },
              notifications: {
                receiveOwnRunResults: true,
                receiveAuthorizedFlowResults: false,
                receiveApprovals: false,
              },
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            nextPrincipals = [...prev.principals, created];
          }
        }
        const added: RemoteDeviceView = {
          id: req.deviceId,
          version: 1,
          name: req.deviceName,
          platform: req.platform === 'ios' || req.platform === 'android' ? req.platform : 'unknown',
          clientKind: 'mobile',
          principalId: assignedPrincipalId,
          publicKey: 'preview-approved',
          authEpoch: 1,
          status: 'active',
          pairedAt: Date.now(),
          lastSeenAt: Date.now(),
        };
        return { ...prev, pendingPairings: remaining, devices: [added, ...prev.devices], principals: nextPrincipals };
      });
      return;
    }

    const payload: Record<string, unknown> = { requestId, approve };
    if (approve && draft.role !== 'owner') {
      if (draft.targetPrincipalId !== '__new__') {
        payload.principalId = draft.targetPrincipalId;
      } else {
        const mode: BotGrantMode = draft.role === 'viewer' ? 'read_only' : 'chat_isolated';
        const grants: Record<string, BotGrantMode> = {};
        for (const botId of draft.grantedBotIds) grants[botId] = mode;
        const req = state()?.pendingPairings.find((p) => p.requestId === requestId);
        payload.newPrincipal = {
          displayName: draft.newMemberName.trim() || req?.deviceName || 'Family member',
          preset: draft.role as PrincipalRolePreset,
          bots: { grants },
        };
      }
    }

    await action.execute(
      () => invoke('remote.decidePairing', payload),
      () => refreshHostViews(),
    );
  }

  async function saveDeviceAcl(
    device: RemoteDeviceView,
    params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload },
  ) {
    if (!props.desktop) {
      setPreviewState((prev) => {
        let nextPrincipals = prev.principals;
        let nextPrincipalId = params.assignPrincipalId ?? device.principalId;
        if (params.savePrincipal) {
          const savedId = params.savePrincipal.id ?? `member:preview-${Date.now()}`;
          nextPrincipalId = savedId;
          const existing = prev.principals.find((p) => p.id === savedId);
          const nextRecord: PrincipalAclPolicyView = {
            id: savedId,
            version: (existing?.version ?? 0) + 1,
            displayName: params.savePrincipal.displayName,
            preset: params.savePrincipal.preset,
            bots: { defaultMode: 'none', grants: params.savePrincipal.bots.grants, canCreateDedicatedBot: false },
            flows: {
              defaultMode: 'none',
              grants: params.savePrincipal.flows.grants,
              canToggleSchedules: params.savePrincipal.flows.canToggleSchedules,
            },
            capabilities: params.savePrincipal.capabilities,
            notifications: params.savePrincipal.notifications,
            ...(params.savePrincipal.quota ? { quota: params.savePrincipal.quota } : {}),
            createdAt: existing?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
          };
          nextPrincipals = existing
            ? prev.principals.map((p) => (p.id === savedId ? nextRecord : p))
            : [...prev.principals, nextRecord];
        }
        return {
          ...prev,
          principals: nextPrincipals,
          devices: prev.devices.map((d) => (d.id === device.id ? { ...d, principalId: nextPrincipalId } : d)),
        };
      });
      return;
    }

    await action.execute(
      async () => {
        let targetPrincipalId = params.assignPrincipalId;
        if (params.savePrincipal) {
          const saved = await invoke<PrincipalAclPolicyView>(
            'remote.savePrincipal',
            params.savePrincipal as unknown as Record<string, unknown>,
          );
          targetPrincipalId = saved.id;
        }
        if (targetPrincipalId && targetPrincipalId !== device.principalId) {
          await invoke('remote.assignDevicePrincipal', {
            deviceId: device.id,
            principalId: targetPrincipalId,
            expectedVersion: device.version,
          });
        }
      },
      () => refreshHostViews(),
    );
  }

  async function commitRename(device: RemoteDeviceView) {
    const nextName = renameDraft().trim();
    if (!nextName) return;
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.map((d) => (d.id === device.id ? { ...d, name: nextName } : d)),
      }));
      setRenamingId(undefined);
      return;
    }
    await action.execute(
      () => invoke('remote.renameDevice', { deviceId: device.id, name: nextName, expectedVersion: device.version }),
      () => {
        setRenamingId(undefined);
        refreshHostViews();
      },
    );
  }

  async function toggleDeviceEnabled(device: RemoteDeviceView) {
    const nextEnabled = device.status !== 'active';
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.map((d) =>
          d.id === device.id ? { ...d, status: nextEnabled ? 'active' : 'disabled' } : d,
        ),
        activeConnections: nextEnabled
          ? prev.activeConnections
          : prev.activeConnections.filter((c) => c.deviceId !== device.id),
      }));
      return;
    }
    await action.execute(
      () =>
        invoke('remote.setDeviceEnabled', {
          deviceId: device.id,
          enabled: nextEnabled,
          expectedVersion: device.version,
        }),
      () => refreshHostViews(),
    );
  }

  async function revokeDevice(device: RemoteDeviceView) {
    setConfirmRevokeId(undefined);
    if (!props.desktop) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.filter((d) => d.id !== device.id),
        activeConnections: prev.activeConnections.filter((c) => c.deviceId !== device.id),
      }));
      return;
    }
    await action.execute(
      () => invoke('remote.revokeDevice', { deviceId: device.id, expectedVersion: device.version }),
      () => refreshHostViews(),
    );
  }

  async function disconnectAll() {
    if (!props.desktop) {
      setPreviewState((prev) => ({ ...prev, activeConnections: [], keepAwakeActive: false }));
      return;
    }
    await action.execute(
      () => invoke('remote.disconnectAll', {}),
      () => refreshHostViews(),
    );
  }

  const remainingQrMs = () => {
    const modal = qrModal();
    return modal ? Math.max(0, modal.expiresAt - nowTick()) : 0;
  };

  return (
    <div class="remote-settings">
      {/* Section 1: Header & Master Kill Switch */}
      <div class="model-settings-header">
        <div class="model-settings-top">
          <div class="remote-heading">
            <h2>{t('remote')}</h2>
            <span class={`status-chip ${statusBadge().chip}`}>
              <span class={`status-dot ${statusBadge().tone}`} />
              {statusBadge().label}
            </span>
          </div>
          <div class="live-actions model-settings-actions">
            <Action
              primary
              icon="plus"
              disabled={!state()?.settings.enabled || action.pending()}
              onClick={() => void openQrPairing()}
            >
              {tr('Connect new phone', '连接新手机')}
            </Action>
          </div>
        </div>
      </div>

      <Show when={props.desktop}>
        <Loading active={query?.loading() ?? false} />
        <ErrorNotice error={query?.error() ?? action.error()} onRetry={query?.refresh} />
      </Show>

      <Show when={state()}>
        {(current) => (
          <>
            <div class="settings-rows">
              <div class="setting-row">
                <SwitchField
                  label={tr('Allow phone remote access', '允许手机远程连接本机')}
                  checked={current().settings.enabled}
                  disabled={action.pending()}
                  onChange={(checked) => void toggleEnabled(checked)}
                />
              </div>

              {/* Section 2: Host Name, Power & Transport Options */}
              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Host display name', '本机显示名称')}</span>
                  <small class="muted">
                    {tr('Fingerprint', '主机指纹')} {current().identity.fingerprint}
                  </small>
                </div>
                <div class="setting-inline-control">
                  <input
                    type="text"
                    class="setting-input"
                    value={hostNameDraft()}
                    maxlength={64}
                    aria-label={tr('Host display name', '本机显示名称')}
                    onInput={(e) => {
                      setHostNameDraft(e.currentTarget.value);
                      setHostNameDirty(true);
                    }}
                  />
                  <Action
                    disabled={!hostNameDirty() || !hostNameDraft().trim() || action.pending()}
                    onClick={() => void saveHostName()}
                  >
                    {t('save')}
                  </Action>
                </div>
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Keep Mac awake while connected', '连接活跃时保持 Mac 不自动休眠')}
                  description={tr(
                    'Prevents idle system sleep while a phone is connected or a run is active; display can still dim and lock.',
                    '仅在有手机在线或运行期间阻止系统自动休眠，屏幕仍可正常熄屏锁屏。',
                  )}
                  checked={current().settings.keepAwakeWhileConnected}
                  disabled={action.pending()}
                  onChange={(checked) => void toggleKeepAwake(checked)}
                />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Connection path', '连接通道模式')}</span>
                  <small class="muted">
                    {current().lan.listening && current().lan.lanHint
                      ? tr(`LAN ${current().lan.lanHint}`, `局域网 ${current().lan.lanHint}`)
                      : tr('Encrypted relay fallback when off Wi-Fi', '离开局域网自动切换零知识加密中继')}
                  </small>
                </div>
                <ChoiceGroup
                  label={tr('Connection path', '连接通道模式')}
                  value={relayModeDraft() ?? current().settings.relayMode}
                  items={[
                    { value: 'default', label: tr('Default relay', '默认加密中继') },
                    { value: 'custom', label: tr('Custom relay', '自建中继') },
                    { value: 'lan_only', label: tr('LAN only', '仅局域网') },
                  ]}
                  onChange={(mode) => {
                    setRelayModeDraft(mode);
                    if (mode === 'custom' && !customRelayDraft().trim()) {
                      setCustomRelayDraft(current().settings.customRelayUrl ?? 'https://relay.example.com');
                      if (!props.desktop) void changeRelayMode('custom', 'https://relay.example.com');
                    } else {
                      void changeRelayMode(mode);
                    }
                  }}
                />
              </div>

              <Show when={(relayModeDraft() ?? current().settings.relayMode) !== 'lan_only'}>
                <div class="setting-row" data-testid="relay-proxy-mode-row">
                  <div class="setting-label">
                    <span>{tr('Relay network proxy', '中继网络代理')}</span>
                  </div>
                  <ChoiceGroup
                    label={tr('Relay network proxy', '中继网络代理')}
                    value={current().settings.relayProxyMode ?? current().relay.proxyMode ?? 'auto'}
                    items={[
                      { value: 'auto', label: tr('Auto', '自动') },
                      { value: 'direct', label: tr('Direct', '直连') },
                      { value: 'system', label: tr('System proxy', '系统代理') },
                    ]}
                    onChange={(mode) => void changeRelayProxyMode(mode)}
                  />
                </div>
              </Show>

              <Show when={(relayModeDraft() ?? current().settings.relayMode) === 'custom'}>
                <div class="setting-row">
                  <div class="setting-label">
                    <span>{tr('Self-hosted relay URL', '自建中继地址')}</span>
                    <Show
                      when={probeFeedback()}
                      fallback={
                        <small class="muted">
                          {tr(
                            'Zero requests are sent to the default relay in custom mode.',
                            '启用自建中继后，桌面端与手机端对官方中继零请求。',
                          )}
                        </small>
                      }
                    >
                      {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
                    </Show>
                  </div>
                  <div class="setting-inline-control">
                    <input
                      type="url"
                      class="setting-input"
                      placeholder="https://relay.example.com"
                      value={customRelayDraft()}
                      aria-label={tr('Self-hosted relay URL', '自建中继地址')}
                      onInput={(e) => {
                        setCustomRelayDraft(e.currentTarget.value);
                        setProbeFeedback(undefined);
                      }}
                    />
                    <Action
                      disabled={!customRelayDraft().trim() || action.pending()}
                      onClick={() => void probeCustomRelay()}
                    >
                      {tr('Test', '探测')}
                    </Action>
                    <Action
                      primary
                      disabled={!customRelayDraft().trim() || action.pending()}
                      onClick={() => void changeRelayMode('custom', customRelayDraft())}
                    >
                      {t('save')}
                    </Action>
                  </div>
                </div>
                <div class="setting-row" data-testid="custom-relay-blind-push-row">
                  <SwitchField
                    label={tr(
                      'Allow encrypted offline push via TideHand blind proxy',
                      '允许经官方盲转通道发送加密离线推送',
                    )}
                    description={
                      (current().settings.pushDeliveryMode ?? 'auto') !== 'disabled'
                        ? tr(
                            'Chat and files stay 100% on your self-hosted relay. Only end-to-end encrypted wakeup payloads are forwarded to APNs/FCM with zero plaintext.',
                            '对话与文件 100% 走自建中继；仅将端侧加密后的密文唤醒包盲转至 APNs/FCM，官方零明文、零存储。',
                          )
                        : tr(
                            'Zero network requests to *.tidehand.app. Use Feishu/Telegram channels or foreground refresh for alerts.',
                            '当前对 *.tidehand.app 严格零网络请求；离线提醒可改用飞书 / Telegram 渠道或手机前台查看。',
                          )
                    }
                    checked={(current().settings.pushDeliveryMode ?? 'auto') !== 'disabled'}
                    disabled={action.pending()}
                    onChange={(checked) => void toggleCustomBlindPush(checked)}
                  />
                </div>
              </Show>

              <Show when={current().relay.testEntryEnabled}>
                <div class="setting-row" data-testid="desktop-test-env-entry">
                  <div class="setting-label">
                    <span>{tr('Test entry · Relay environment', '测试入口 · 中继环境')}</span>
                    <Show
                      when={envProbeFeedback()}
                      fallback={<small class="muted">{OFFICIAL_RELAY_URLS[current().relay.env]}</small>}
                    >
                      {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
                    </Show>
                  </div>
                  <div class="setting-inline-control">
                    <ChoiceGroup
                      label={tr('Test entry · Relay environment', '测试入口 · 中继环境')}
                      value={current().relay.env}
                      items={[
                        { value: 'production' as RelayEnvironment, label: tr('Production', '线上环境') },
                        { value: 'staging' as RelayEnvironment, label: tr('Staging', 'Staging 环境') },
                      ]}
                      onChange={(nextEnv) => void changeRelayEnv(nextEnv)}
                    />
                    <Action
                      disabled={action.pending()}
                      onClick={() => void probeActiveOfficialEnv(current().relay.env)}
                    >
                      {tr('Test', '探测')}
                    </Action>
                  </div>
                </div>
              </Show>

              <Show when={current().relay.diagnostics?.suspectedProxyCut && current().relay.mode !== 'lan_only'}>
                <div class="setting-row" data-testid="remote-proxy-diagnostics-row">
                  <div class="setting-label">
                    <span>{tr('Proxy stability notice', '代理长连接诊断提示')}</span>
                    <small class="danger-link">
                      {current().relay.diagnostics?.periodicCutIntervalSec
                        ? tr(
                            `Detected repeated relay drops around every ${current().relay.diagnostics!.periodicCutIntervalSec}s. Consider setting ${(() => {
                              try {
                                return new URL(current().relay.url).host;
                              } catch {
                                return 'relay.tidehand.app';
                              }
                            })()} to Direct or a long-lived proxy node.`,
                            `检测到中继连接约每 ${current().relay.diagnostics!.periodicCutIntervalSec} 秒规律断开。建议在本机代理规则中将 ${(() => {
                              try {
                                return new URL(current().relay.url).host;
                              } catch {
                                return 'relay.tidehand.app';
                              }
                            })()} 设为直连或换用长连接稳定节点。`,
                          )
                        : tr(
                            'Detected repeated relay handshake timeouts while a local proxy or TUN interface is active. Consider bypassing the proxy for the relay domain.',
                            '检测到本机代理/TUN 环境下中继握手多次超时，建议将中继域名加入直连分流规则。',
                          )}
                    </small>
                  </div>
                </div>
              </Show>

              <div class="setting-row" data-testid="remote-push-level-row">
                <div class="setting-label">
                  <span>{tr('Mobile push notifications', '手机离线推送策略')}</span>
                  <Show
                    when={testPushFeedback()}
                    fallback={
                      <small class="muted">
                        {tr(
                          'Default sends only approvals, input requests, and failures, and pauses while this Mac window is active.',
                          '默认仅在需要授权、提问输入或运行失败时推送，且本机窗口处于前台时自动抑制打扰。',
                        )}
                      </small>
                    }
                  >
                    {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
                  </Show>
                </div>
                <div class="setting-inline-control">
                  <ChoiceGroup
                    label={tr('Mobile push notifications', '手机离线推送策略')}
                    value={(current().settings.pushNotificationLevel ?? 'needs_me') as PushNotificationLevel}
                    items={[
                      { value: 'needs_me' as PushNotificationLevel, label: tr('Needs me', '仅需介入') },
                      { value: 'all' as PushNotificationLevel, label: tr('All', '全部') },
                      { value: 'off' as PushNotificationLevel, label: tr('Off', '关闭') },
                    ]}
                    onChange={(next) => void changePushNotificationLevel(next)}
                  />
                  <Action disabled={action.pending()} onClick={() => void sendTestMobilePush()}>
                    {tr('Send test push', '发送测试推送')}
                  </Action>
                </div>
              </div>

              <div class="setting-row" data-testid="remote-overlay-direct-row">
                <SwitchField
                  label={tr('Virtual LAN direct (Tailscale / WireGuard)', '虚拟内网直连（Tailscale / WireGuard）')}
                  description={
                    (current().overlay?.endpoints.length ?? 0) > 0
                      ? tr(
                          `Owner devices can connect directly off Wi-Fi (${current().overlay!.endpoints[0]}). Never shared with family/guest devices.`,
                          `本人设备离开局域网也可优先直连（${current().overlay!.endpoints[0]}），绝不向家人/访客设备暴露。`,
                        )
                      : tr(
                          'Automatically uses Tailscale MagicDNS or WireGuard/ZeroTier when installed, keeping inner E2EE enforced.',
                          '本机安装 Tailscale / WireGuard / ZeroTier 时自动优先直连，内层仍全程 E2EE 加密。',
                        )
                  }
                  checked={current().settings.allowOverlayDirect !== false}
                  disabled={action.pending()}
                  onChange={(checked) => void toggleOverlayDirect(checked)}
                />
              </div>

              <Show when={current().settings.allowOverlayDirect !== false}>
                <div class="setting-row" data-testid="remote-custom-direct-row">
                  <div class="setting-label">
                    <span>{tr('Custom direct endpoints', '自定义直连地址（可选）')}</span>
                    <Show
                      when={directFeedback()}
                      fallback={
                        <small class="muted">
                          {tr(
                            'Optional comma-separated host:port or wss:// URLs (e.g. mac.tail1234.ts.net:49218).',
                            '可选，逗号分隔的 host:port 或 wss:// 地址（例如 mac.tail1234.ts.net:49218）。',
                          )}
                        </small>
                      }
                    >
                      {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
                    </Show>
                  </div>
                  <div class="setting-inline-control">
                    <input
                      type="text"
                      class="setting-input"
                      placeholder="mac.tail1234.ts.net:49218"
                      value={customDirectDraft()}
                      aria-label={tr('Custom direct endpoints', '自定义直连地址')}
                      onInput={(e) => {
                        setCustomDirectDraft(e.currentTarget.value);
                        setCustomDirectDirty(true);
                        setDirectFeedback(undefined);
                      }}
                    />
                    <Action
                      disabled={!customDirectDirty() || action.pending()}
                      onClick={() => void saveCustomDirectEndpoints()}
                    >
                      {t('save')}
                    </Action>
                  </div>
                </div>
              </Show>

              <div class="setting-row">
                <SwitchField
                  label={tr('Embedded local relay', '本机内置中继')}
                  description={
                    current().relay.localRelay?.running && current().relay.localRelay?.httpUrl
                      ? tr(
                          `Running on ${current().relay.localRelay!.httpUrl}`,
                          `运行中：${current().relay.localRelay!.httpUrl}`,
                        )
                      : tr(
                          'Start a lightweight loopback relay on this Mac for local verification or self-hosted routing.',
                          '在本机回环地址启动轻量零知识中继，便于局域网/自建验证。',
                        )
                  }
                  checked={current().relay.localRelay?.running === true}
                  disabled={action.pending()}
                  onChange={(checked) => void toggleLocalRelay(checked)}
                />
              </div>
            </div>

            {/* Section 3: Pending Pairing Approvals */}
            <Show when={current().pendingPairings.length > 0}>
              <section class="remote-section">
                <div class="remote-section-head">
                  <h3>{tr('Pending pairing confirmation', '待确认配对申请')}</h3>
                </div>
                <ul class="live-rows">
                  <For each={current().pendingPairings}>
                    {(req) => {
                      const draft = () => getPairingDraft(req.requestId);
                      const hasSensitiveBotSelected = () =>
                        draft().role !== 'owner' &&
                        draft().targetPrincipalId === '__new__' &&
                        draft().grantedBotIds.some((id) => {
                          const bot = availableBots().find((b) => b.id === id);
                          return Boolean(
                            bot &&
                              (bot.workspacePath ||
                                bot.permissionPolicy === 'trusted' ||
                                bot.permissionPolicy === 'workspace_auto'),
                          );
                        });
                      return (
                        <li class="live-row remote-pending-row" data-testid={`pending-pairing-${req.requestId}`}>
                          <div class="remote-pending-main">
                            <div class="remote-device-title">
                              <strong>{req.deviceName}</strong>
                              <span class="status-chip">{req.platform.toUpperCase()}</span>
                              <Show when={req.replacesExisting}>
                                <span class="status-chip warn">{tr('Re-pairing', '覆盖旧配对')}</span>
                              </Show>
                            </div>
                            <div class="remote-verify-line">
                              <span class="muted">{tr('Verify code', '核对码')}</span>
                              <code class="remote-verify-code">{req.verifyCode}</code>
                            </div>

                            <div class="remote-pending-acl">
                              <ChoiceGroup
                                label={tr('Access role', '访问角色')}
                                value={draft().role}
                                items={[
                                  { value: 'owner' as const, label: tr('Owner (Default)', '本人设备（默认）') },
                                  { value: 'family' as const, label: tr('Family', '家人共享') },
                                  { value: 'viewer' as const, label: tr('Read-only', '只读') },
                                ]}
                                onChange={(role) => updatePairingDraft(req.requestId, { role })}
                              />

                              <Show when={draft().role !== 'owner'}>
                                <div class="remote-pending-acl-form">
                                  <div class="remote-pending-acl-row">
                                    <select
                                      class="setting-select"
                                      aria-label={tr('Member', '所属成员')}
                                      value={draft().targetPrincipalId}
                                      onChange={(e) =>
                                        updatePairingDraft(req.requestId, { targetPrincipalId: e.currentTarget.value })
                                      }
                                    >
                                      <option value="__new__">{tr('Create new member', '新建成员')}</option>
                                      <For each={familyPrincipals()}>
                                        {(p) => <option value={p.id}>{p.displayName}</option>}
                                      </For>
                                    </select>
                                    <Show when={draft().targetPrincipalId === '__new__'}>
                                      <input
                                        type="text"
                                        class="setting-input"
                                        maxlength={64}
                                        placeholder={tr('Member name (e.g. Mom)', '成员名称（如：妈妈）')}
                                        value={draft().newMemberName}
                                        onInput={(e) =>
                                          updatePairingDraft(req.requestId, { newMemberName: e.currentTarget.value })
                                        }
                                      />
                                    </Show>
                                  </div>

                                  <Show when={draft().targetPrincipalId === '__new__' && availableBots().length > 0}>
                                    <div class="remote-pending-bot-checks">
                                      <span class="muted">{tr('Share BOTs:', '授权可访问的 BOT：')}</span>
                                      <For each={availableBots()}>
                                        {(bot) => (
                                          <label class="remote-bot-check">
                                            <input
                                              type="checkbox"
                                              checked={draft().grantedBotIds.includes(bot.id)}
                                              onChange={() => togglePairingBot(req.requestId, bot.id)}
                                            />
                                            <span>{bot.name}</span>
                                          </label>
                                        )}
                                      </For>
                                    </div>
                                  </Show>

                                  <Show when={hasSensitiveBotSelected()}>
                                    <p class="remote-acl-warn">
                                      <Icon name="shield" />
                                      <span>
                                        {tr(
                                          'Selected BOT binds a local directory or trusted policy; tool calls will require your confirmation and block global MCP.',
                                          '所选 BOT 绑定了本地目录或自动授权策略，家人使用时将强制需要你确认工具操作并屏蔽全局 MCP。',
                                        )}
                                      </span>
                                    </p>
                                  </Show>
                                </div>
                              </Show>
                            </div>
                          </div>
                          <div class="live-actions">
                            <Action
                              disabled={action.pending()}
                              onClick={() => void decidePairing(req.requestId, false)}
                            >
                              {tr('Decline', '拒绝')}
                            </Action>
                            <Action
                              primary
                              disabled={action.pending()}
                              onClick={() => void decidePairing(req.requestId, true)}
                            >
                              {tr('Allow', '允许')}
                            </Action>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </section>
            </Show>

            {/* Section 4: Paired Devices List */}
            <section class="remote-section">
              <div class="remote-section-head">
                <h3>{tr('Paired devices', '已配对设备')}</h3>
                <Show when={current().activeConnections.length > 0}>
                  <Action disabled={action.pending()} onClick={() => void disconnectAll()}>
                    {tr('Disconnect all', '全部断开')}
                  </Action>
                </Show>
              </div>

              <Show
                when={current().devices.length > 0}
                fallback={
                  <Empty
                    icon="devices"
                    compact
                    label={tr('No phones or computers paired yet', '暂未配对任何手机或电脑')}
                  />
                }
              >
                <ul class="live-rows">
                  <For each={current().devices}>
                    {(device) => {
                      const route = () => activeRouteByDevice().get(device.id);
                      const isRenaming = () => renamingId() === device.id;
                      const isConfirmingRevoke = () => confirmRevokeId() === device.id;

                      return (
                        <li class="live-row remote-device-row">
                          <div class="remote-device-main">
                            <div class="remote-device-title">
                              <span
                                class={
                                  route()
                                    ? 'status-dot active'
                                    : device.status === 'disabled'
                                      ? 'status-dot warn'
                                      : 'status-dot paused'
                                }
                              />
                              <Show
                                when={!isRenaming()}
                                fallback={
                                  <div class="setting-inline-control">
                                    <input
                                      type="text"
                                      class="setting-input"
                                      value={renameDraft()}
                                      maxlength={80}
                                      onInput={(e) => setRenameDraft(e.currentTarget.value)}
                                    />
                                    <Action primary onClick={() => void commitRename(device)}>
                                      {t('save')}
                                    </Action>
                                    <Action onClick={() => setRenamingId(undefined)}>{t('cancel')}</Action>
                                  </div>
                                }
                              >
                                <strong class="remote-device-name">{device.name}</strong>
                              </Show>
                              <Show when={route()}>
                                {(r) => (
                                  <span class="status-chip passed">
                                    {r() === 'lan'
                                      ? tr('LAN', '局域网')
                                      : r() === 'overlay'
                                        ? tr('Virtual LAN', '虚拟内网')
                                        : tr('Encrypted relay', '加密中继')}
                                  </span>
                                )}
                              </Show>
                              <span class="status-chip">{describeDevicePrincipal(device)}</span>
                              <Show when={!route() && device.status === 'disabled'}>
                                <span class="status-chip warn">{tr('Paused', '已暂停')}</span>
                              </Show>
                            </div>
                            <p class="muted remote-device-meta">
                              {device.clientKind === 'desktop' ||
                              device.platform === 'macos' ||
                              device.platform === 'windows' ||
                              device.platform === 'linux'
                                ? `${tr('Desktop', '电脑端')} · ${device.platform.toUpperCase()}`
                                : device.platform.toUpperCase()}
                              {' · '}
                              {tr('Last active', '最近活跃')}{' '}
                              {timestamp(device.lastSeenAt ?? device.pairedAt, locale())}
                            </p>
                          </div>

                          <Show
                            when={!isConfirmingRevoke()}
                            fallback={
                              <div class="live-actions">
                                <span class="muted">
                                  {tr('Remove device and wipe cache?', '移除并清空手机离线缓存？')}
                                </span>
                                <Action onClick={() => setConfirmRevokeId(undefined)}>{t('cancel')}</Action>
                                <Action primary onClick={() => void revokeDevice(device)}>
                                  {tr('Remove', '确认移除')}
                                </Action>
                              </div>
                            }
                          >
                            <div class="live-actions row-secondary">
                              <Action onClick={() => setAclDrawerDeviceId(device.id)}>
                                {tr('Permissions', '权限')}
                              </Action>
                              <Action
                                onClick={() => {
                                  setRenamingId(device.id);
                                  setRenameDraft(device.name);
                                }}
                              >
                                {tr('Rename', '重命名')}
                              </Action>
                              <Action disabled={action.pending()} onClick={() => void toggleDeviceEnabled(device)}>
                                {device.status === 'active' ? tr('Pause', '暂停') : tr('Resume', '恢复')}
                              </Action>
                              <Action disabled={action.pending()} onClick={() => setConfirmRevokeId(device.id)}>
                                <span class="danger-link">{tr('Remove', '移除')}</span>
                              </Action>
                            </div>
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </section>
            {/* Section 5: Connected Remote Computers (Client Mode — M19) */}
            <section class="remote-section" data-testid="remote-client-hosts-section">
              <div class="remote-section-head">
                <h3>{tr('Connected remote computers', '已连接的远程电脑')}</h3>
                <Action icon="plus" onClick={() => setConnectHostOpen(true)}>
                  {tr('Connect computer', '连接远程电脑')}
                </Action>
              </div>

              <Show
                when={(clientState()?.hosts.length ?? 0) > 0}
                fallback={
                  <Empty
                    icon="monitor"
                    compact
                    label={tr('Not connected to any remote TideHand computer yet', '暂未连接其他搭把手电脑')}
                  />
                }
              >
                <div class="settings-rows remote-client-startup-row">
                  <div class="setting-row">
                    <span>{tr('Default workspace on launch', '启动时默认进入')}</span>
                    <select
                      class="setting-select"
                      aria-label={tr('Default workspace on launch', '启动时默认进入')}
                      value={
                        clientState()?.startupTarget.mode === 'host'
                          ? `host:${(clientState()?.startupTarget as { mode: 'host'; hostId: string } | undefined)?.hostId ?? ''}`
                          : (clientState()?.startupTarget.mode ?? 'local')
                      }
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        const next: RemoteStartupTarget =
                          val === 'local'
                            ? { mode: 'local' }
                            : val === 'last_used'
                              ? { mode: 'last_used' }
                              : { mode: 'host', hostId: val.replace(/^host:/, '') };
                        if (!props.desktop) {
                          setPreviewClientState((prev) => ({ ...prev, startupTarget: next }));
                          return;
                        }
                        void action.execute(() => invoke('remoteClients.setStartupTarget', next));
                      }}
                    >
                      <option value="local">{tr('This Mac (Local)', '本机')}</option>
                      <option value="last_used">{tr('Remember last used', '记住上次使用的电脑')}</option>
                      <For each={clientState()?.hosts ?? []}>
                        {(h) => <option value={`host:${h.hostId}`}>{h.alias}</option>}
                      </For>
                    </select>
                  </div>
                </div>

                <ul class="live-rows">
                  <For each={clientState()?.hosts ?? []}>
                    {(remoteHost: RemoteHostPublicEntry) => {
                      const isActive = () => clientState()?.activeHostId === remoteHost.hostId;
                      const isRenaming = () => renamingRemoteHostId() === remoteHost.hostId;
                      const isConfirmingRemove = () => confirmRemoveRemoteHostId() === remoteHost.hostId;
                      const isOnline = () => remoteHost.connectionState.kind === 'online';
                      const roleLabel = () => {
                        const preset = remoteHost.effectiveAcl?.preset;
                        if (preset === 'family') return tr('Family', '家人共享');
                        if (preset === 'viewer') return tr('Read-only', '只读');
                        return tr('Owner', '本人');
                      };

                      return (
                        <li class="live-row remote-device-row">
                          <div class="remote-device-main">
                            <div class="remote-device-title">
                              <span class={isOnline() ? 'status-dot active' : 'status-dot warn'} />
                              <Show
                                when={!isRenaming()}
                                fallback={
                                  <div class="setting-inline-control">
                                    <input
                                      type="text"
                                      class="setting-input"
                                      value={renameRemoteHostDraft()}
                                      maxlength={80}
                                      onInput={(e) => setRenameRemoteHostDraft(e.currentTarget.value)}
                                    />
                                    <Action
                                      primary
                                      onClick={() => {
                                        const nextAlias = renameRemoteHostDraft().trim();
                                        if (!nextAlias) return;
                                        if (!props.desktop) {
                                          setPreviewClientState((prev) => ({
                                            ...prev,
                                            hosts: prev.hosts.map((h) =>
                                              h.hostId === remoteHost.hostId ? { ...h, alias: nextAlias } : h,
                                            ),
                                          }));
                                          setRenamingRemoteHostId(undefined);
                                          return;
                                        }
                                        void action.execute(
                                          () =>
                                            invoke('remoteClients.renameHost', {
                                              hostId: remoteHost.hostId,
                                              alias: nextAlias,
                                            }),
                                          () => setRenamingRemoteHostId(undefined),
                                        );
                                      }}
                                    >
                                      {t('save')}
                                    </Action>
                                    <Action onClick={() => setRenamingRemoteHostId(undefined)}>{t('cancel')}</Action>
                                  </div>
                                }
                              >
                                <strong class="remote-device-name">{remoteHost.alias}</strong>
                              </Show>
                              <Show
                                when={isOnline()}
                                fallback={
                                  <span class="status-chip warn">
                                    {remoteHost.connectionState.kind === 'connecting'
                                      ? tr('Connecting', '连接中')
                                      : tr('Reconnecting', '重连中')}
                                  </span>
                                }
                              >
                                <span class="status-chip passed">
                                  {remoteHost.route === 'lan'
                                    ? tr('LAN', '局域网')
                                    : remoteHost.route === 'overlay'
                                      ? tr('Virtual LAN', '虚拟内网')
                                      : tr('Encrypted relay', '加密中继')}
                                </span>
                              </Show>
                              <span class="status-chip">{roleLabel()}</span>
                              <Show when={isActive()}>
                                <span class="status-chip">{tr('Active', '当前')}</span>
                              </Show>
                            </div>
                            <p class="muted remote-device-meta">
                              #{remoteHost.fingerprint}
                              {' · '}
                              {isOnline()
                                ? remoteHost.route === 'lan'
                                  ? (remoteHost.activeEndpoint ??
                                    remoteHost.dynamicLanHint ??
                                    remoteHost.lanHint ??
                                    remoteHost.relayUrl)
                                  : remoteHost.route === 'overlay'
                                    ? (remoteHost.activeEndpoint ?? remoteHost.relayUrl)
                                    : remoteHost.relayUrl
                                : remoteHost.relayUrl}
                            </p>
                          </div>

                          <Show
                            when={!isConfirmingRemove()}
                            fallback={
                              <div class="live-actions">
                                <span class="muted">
                                  {tr('Disconnect and erase local cache?', '解绑并清空本地离线缓存？')}
                                </span>
                                <Action onClick={() => setConfirmRemoveRemoteHostId(undefined)}>{t('cancel')}</Action>
                                <Action
                                  primary
                                  onClick={() => {
                                    if (!props.desktop) {
                                      setPreviewClientState((prev) => ({
                                        ...prev,
                                        activeHostId:
                                          prev.activeHostId === remoteHost.hostId ? 'local' : prev.activeHostId,
                                        hosts: prev.hosts.filter((h) => h.hostId !== remoteHost.hostId),
                                      }));
                                      setConfirmRemoveRemoteHostId(undefined);
                                      return;
                                    }
                                    void action.execute(
                                      () => invoke('remoteClients.removeHost', { hostId: remoteHost.hostId }),
                                      () => setConfirmRemoveRemoteHostId(undefined),
                                    );
                                  }}
                                >
                                  {tr('Remove', '确认移除')}
                                </Action>
                              </div>
                            }
                          >
                            <div class="live-actions row-secondary">
                              <Action
                                disabled={!isActive() && action.pending()}
                                onClick={() => {
                                  const nextId = isActive() ? 'local' : remoteHost.hostId;
                                  if (!props.desktop) {
                                    setPreviewClientState((prev) => ({ ...prev, activeHostId: nextId }));
                                    return;
                                  }
                                  if (nextId === 'local') {
                                    // Escaping back to local bypasses shared pending locks so it is always immediately responsive.
                                    void invoke('remoteClients.selectHost', { hostId: 'local' })
                                      .then(() => refreshHostViews())
                                      .catch(() => {});
                                    return;
                                  }
                                  void action.execute(() => invoke('remoteClients.selectHost', { hostId: nextId }));
                                }}
                              >
                                {isActive() ? tr('Switch to This Mac', '切回本机') : tr('Switch', '切换')}
                              </Action>
                              <Action
                                onClick={() => {
                                  setRenamingRemoteHostId(remoteHost.hostId);
                                  setRenameRemoteHostDraft(remoteHost.alias);
                                }}
                              >
                                {tr('Rename', '重命名')}
                              </Action>
                              <Action
                                disabled={action.pending()}
                                onClick={() => setConfirmRemoveRemoteHostId(remoteHost.hostId)}
                              >
                                <span class="danger-link">{tr('Remove', '移除')}</span>
                              </Action>
                            </div>
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </section>

            {/* Section 6: Read-Only Remote Audit Log (M16 P2) */}
            <section class="remote-section">
              <div class="remote-section-head">
                <h3>{tr('Remote activity log', '远程操作审计日志')}</h3>
                <Action onClick={() => setShowAuditLog((v) => !v)}>
                  {showAuditLog() ? tr('Hide', '收起') : tr('View log', '查看日志')}
                </Action>
              </div>
              <Show when={showAuditLog()}>
                <Show
                  when={auditRows().length > 0}
                  fallback={
                    <p class="muted remote-device-meta">
                      {tr('No remote activity recorded yet.', '暂无远程操作记录。')}
                    </p>
                  }
                >
                  <ul class="live-rows">
                    <For each={auditRows()}>
                      {(row) => (
                        <li class="live-row remote-audit-row">
                          <div class="remote-device-main">
                            <div class="remote-device-title">
                              <span class={row.outcome === 'ok' ? 'status-dot active' : 'status-dot warn'} />
                              <strong>{row.deviceName}</strong>
                              <span class={row.outcome === 'denied' ? 'status-chip warn' : 'status-chip'}>
                                {row.event}
                              </span>
                            </div>
                            <p class="muted remote-device-meta">{row.summary}</p>
                          </div>
                          <span class="muted remote-audit-time">{timestamp(row.ts, locale())}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </Show>
            </section>
          </>
        )}
      </Show>

      {/* Host ACL Permissions Modal (M18) */}
      <Show when={aclDrawerDeviceId() ? state()?.devices.find((d) => d.id === aclDrawerDeviceId()) : undefined}>
        {(device) => (
          <PrincipalAclDrawer
            deviceId={device().id}
            deviceName={device().name}
            currentPrincipalId={device().principalId}
            principals={state()?.principals ?? []}
            bots={availableBots()}
            groupChats={availableGroupChats()}
            flows={availableFlows()}
            pending={action.pending()}
            onClose={() => setAclDrawerDeviceId(undefined)}
            onSave={(params) => saveDeviceAcl(device(), params)}
          />
        )}
      </Show>

      {/* Connect Remote Computer Modal (M19) */}
      <Show when={connectHostOpen()}>
        <ConnectRemoteHostModal
          desktop={Boolean(props.desktop)}
          discoveredLanHosts={clientState()?.discoveredLanHosts ?? []}
          pendingPairing={clientState()?.pendingPairing}
          onPaired={() => {
            if (!props.desktop) {
              setPreviewClientState(createPreviewRemoteClientsState('multi'));
            }
          }}
          onClose={() => setConnectHostOpen(false)}
        />
      </Show>

      {/* QR Code Pairing Modal — seamlessly transitions to inline confirmation once scanned (M1) */}
      <Show when={qrModal()}>
        {(modal) => (
          <Modal
            title={
              modalPendingPairing() ? tr('Confirm pairing', '确认配对请求') : tr('Connect new phone', '扫码连接新手机')
            }
            class="remote-qr-modal"
            onClose={() => void closeQrPairing()}
          >
            <Show
              when={modalPendingPairing()}
              fallback={
                <div class="remote-qr-body">
                  <div class="remote-qr-frame" aria-label={tr('Pairing QR code', '配对二维码')}>
                    <div class="remote-qr-svg" innerHTML={modal().qrSvg} />
                  </div>

                  <div class="remote-qr-meta">
                    <span class="muted">
                      {remainingQrMs() > 0
                        ? tr(
                            `Expires in ${formatCountdown(remainingQrMs())}`,
                            `有效期剩余 ${formatCountdown(remainingQrMs())}`,
                          )
                        : tr('QR code expired', '二维码已过期')}
                    </span>
                    <div class="live-actions">
                      <Action icon="refresh" disabled={action.pending()} onClick={() => void openQrPairing()}>
                        {tr('Refresh', '刷新')}
                      </Action>
                      <Action icon="copy" onClick={() => void copyPairingLink()}>
                        {copiedLink() ? tr('Copied', '已复制') : tr('Copy link', '复制配对链接')}
                      </Action>
                    </div>
                  </div>
                </div>
              }
            >
              {(req) => {
                const draft = () => getPairingDraft(req().requestId);
                const hasSensitiveBotSelected = () =>
                  draft().role !== 'owner' &&
                  draft().targetPrincipalId === '__new__' &&
                  draft().grantedBotIds.some((id) => {
                    const bot = availableBots().find((b) => b.id === id);
                    return Boolean(
                      bot &&
                        (bot.workspacePath ||
                          bot.permissionPolicy === 'trusted' ||
                          bot.permissionPolicy === 'workspace_auto'),
                    );
                  });
                return (
                  <div class="remote-qr-confirm" data-testid={`qr-inline-confirm-${req().requestId}`}>
                    <div class="remote-device-title">
                      <strong>{req().deviceName}</strong>
                      <span class="status-chip">{req().platform.toUpperCase()}</span>
                      <Show when={req().replacesExisting}>
                        <span class="status-chip warn">{tr('Re-pairing', '覆盖旧配对')}</span>
                      </Show>
                    </div>

                    <div class="remote-verify-line">
                      <span class="muted">{tr('Verify code', '核对码')}</span>
                      <code class="remote-verify-code">{req().verifyCode}</code>
                    </div>

                    <div class="remote-pending-acl">
                      <ChoiceGroup
                        label={tr('Access role', '访问角色')}
                        value={draft().role}
                        items={[
                          { value: 'owner' as const, label: tr('Owner (Default)', '本人设备（默认）') },
                          { value: 'family' as const, label: tr('Family', '家人共享') },
                          { value: 'viewer' as const, label: tr('Read-only', '只读') },
                        ]}
                        onChange={(role) => updatePairingDraft(req().requestId, { role })}
                      />

                      <Show when={draft().role !== 'owner'}>
                        <div class="remote-pending-acl-form">
                          <div class="remote-pending-acl-row">
                            <select
                              class="setting-select"
                              aria-label={tr('Member', '所属成员')}
                              value={draft().targetPrincipalId}
                              onChange={(e) =>
                                updatePairingDraft(req().requestId, { targetPrincipalId: e.currentTarget.value })
                              }
                            >
                              <option value="__new__">{tr('Create new member', '新建成员')}</option>
                              <For each={familyPrincipals()}>
                                {(p) => <option value={p.id}>{p.displayName}</option>}
                              </For>
                            </select>
                            <Show when={draft().targetPrincipalId === '__new__'}>
                              <input
                                type="text"
                                class="setting-input"
                                maxlength={64}
                                placeholder={tr('Member name (e.g. Mom)', '成员名称（如：妈妈）')}
                                value={draft().newMemberName}
                                onInput={(e) =>
                                  updatePairingDraft(req().requestId, { newMemberName: e.currentTarget.value })
                                }
                              />
                            </Show>
                          </div>

                          <Show when={draft().targetPrincipalId === '__new__' && availableBots().length > 0}>
                            <div class="remote-pending-bot-checks">
                              <span class="muted">{tr('Share BOTs:', '授权可访问的 BOT：')}</span>
                              <For each={availableBots()}>
                                {(bot) => (
                                  <label class="remote-bot-check">
                                    <input
                                      type="checkbox"
                                      checked={draft().grantedBotIds.includes(bot.id)}
                                      onChange={() => togglePairingBot(req().requestId, bot.id)}
                                    />
                                    <span>{bot.name}</span>
                                  </label>
                                )}
                              </For>
                            </div>
                          </Show>

                          <Show when={hasSensitiveBotSelected()}>
                            <p class="remote-acl-warn">
                              <Icon name="shield" />
                              <span>
                                {tr(
                                  'Selected BOT binds a local directory or trusted policy; tool calls will require your confirmation and block global MCP.',
                                  '所选 BOT 绑定了本地目录或自动授权策略，家人使用时将强制需要你确认工具操作并屏蔽全局 MCP。',
                                )}
                              </span>
                            </p>
                          </Show>
                        </div>
                      </Show>
                    </div>

                    <div class="remote-qr-confirm-actions">
                      <Action
                        disabled={action.pending()}
                        onClick={async () => {
                          await decidePairing(req().requestId, false);
                          await closeQrPairing(true);
                        }}
                      >
                        {tr('Decline', '拒绝')}
                      </Action>
                      <Action
                        primary
                        disabled={action.pending()}
                        onClick={async () => {
                          await decidePairing(req().requestId, true);
                          await closeQrPairing(true);
                        }}
                      >
                        {tr('Allow', '确认允许')}
                      </Action>
                    </div>
                  </div>
                );
              }}
            </Show>
          </Modal>
        )}
      </Show>
    </div>
  );
}
