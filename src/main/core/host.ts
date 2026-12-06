import { normalizeLocale } from '@tidehand/i18n';
import { isLoopbackHostname, MIN_SUPPORTED_MOBILE_VERSION, signBlindPushDispatch } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { findAppCatalogEntry } from '../../shared/app-catalog';
import { providerPreset } from '../../shared/provider-presets';
import { oauthAllowedHosts } from '../../shared/provider-oauth';
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Domains,
  type HostChangeDetail,
  type Item,
  type Models,
  type ObjectRef,
  type Runs,
  type Store,
} from '../../shared/host';
import { createDiagnosticsService, type DiagnosticsDesktopHooks } from '../diagnostics';
import { createDesktopTelemetryService, type CrashReporterSyncPayload } from '../telemetry';
import {
  buildDailyRuntimeHealthEvent,
  buildRunHealthEvents,
  buildUncleanExitEvent,
  classifyToolCategory,
} from '../telemetry/health-signals';
import { resolveMainBuildCommit } from './build-info';
import { createLogger } from '../diagnostics/logger';
import { classifyAttachment } from '../domains/attachments';
import { createDictation } from '../domains/dictation';
import { createUnifiedInbox } from '../domains/inbox';
import type {
  BrowserTakeoverSnapshot,
  CuaPermissionSnapshot,
  PendingPairingSnapshot,
  UnifiedInboxDomain,
} from '../domains/inbox-types';
import { buildCompactionPrompt, type CompactionSummarizer } from '../domains/context';
import { createOnboardingDomain } from '../domains/onboarding';
import { createSideQuestion } from '../domains/side-question';
import { openWorkspace } from '../storage/sqlite';
import { countRunsByStatuses } from '../storage/indexed-queries';
import { createArtifacts } from '../storage/artifacts';
import { createRuntime } from '../runtime/runs';
import { createProcessRegistry, type TrackProcess } from '../runtime/process-registry';
import { createChannels } from '../channels';
import { createLocalAgentApi } from '../local-agent';
import type { CreateComputerUseOptions, MacPermissionsSnapshot } from '../integrations/computer-use';
import type { RuntimeFetch } from '../models/runtimes/download';
import { fetchRuntimeAssetNode } from '../models/runtimes/node-fetch';
import { createScheduler } from '../schedules';
import { createActions } from '../desktop/actions';
import { createProviderImport } from '../models/provider-import';
import { createUsageService } from '../usage';
import {
  createRemoteAclStore,
  createRemoteAuditStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemotePushService,
  createRemoteService,
  createHostIdentityService,
  DEFAULT_RELAY_HTTP_URL,
  isDesktopTestBuild,
  isOwnerPolicy,
  type OutboundPushDispatch,
  type PowerBlocker,
  type RemoteAclStore,
} from '../remote';
import type { AppearanceService } from '../appearance';
import type { RedactedModelSummary, SettingsBridge } from '../domains/settings-tools';
import type { ChannelBridge } from '../domains/channel-outbound-tools';
import type { EngineeringCapabilities } from '../domains/engineering-tools';
import { registerArtifactView } from '../desktop/artifact-sandbox';
import type { LoginItemService } from '../desktop/login-item';
import { registerMcpAppView } from '../desktop/mcp-sandbox';
import { evaluateRunNotification, isProactiveRun, type FlowNotifyPolicy } from '../desktop/notification-policy';
import { createUpdateService, type UpdateBackend } from '../desktop/updater';
import { createCoreSecrets, type SecretBackend } from './secrets';
import {
  canAccessGroupSession,
  canAccessSession,
  canWriteSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  OWNER_PRINCIPAL_ID,
} from '../remote/acl';
import { createCoreSettings, type CoreSettingsHooks, type DesktopBehavior } from './settings';
import { createSettingsOverviewService } from './settings-overview';

export type CoreSecrets = ReturnType<typeof createCoreSecrets>;

export type ChannelCapableDomains = Domains & {
  setWebhookRelayBridge?(bridge: {
    getHostId: () => Promise<string | undefined>;
    getPublicRelayStatus: () => import('../domains/webhooks').WebhookPublicRelayStatus;
    onPublicEndpointsChanged: () => void;
    onPublicEndpointDeleted: (endpointId: string) => void;
  }): void;
  listPublicWebhookEndpoints?(): import('@tidehand/remote-protocol').WebhookEndpointSyncEntry[];
  setScheduleChangeHook?(fn: (scheduleId: string, exemptRunId?: string) => void): void;
  setScheduleRunNowHook?(fn: (scheduleId: string, requestId: string) => { id?: string; runId?: string }): void;
  setCodexSearchDelegate?(
    fn: (
      query: string,
      signal: AbortSignal,
    ) => Promise<{
      query: string;
      provider: string;
      answer?: string;
      results: Array<{ title: string; url: string; snippet: string }>;
    } | null>,
  ): void;
  setSettingsBridge?(bridge: SettingsBridge): void;
  setChannelBridge?(bridge: ChannelBridge): void;
  setEngineeringCapabilities?(caps: EngineeringCapabilities): void;
  setCompactionSummarizer?(fn: CompactionSummarizer | undefined): void;
  submitChannelMessage?(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  startFlowWithOrigin?(input: Data, origin: Data): { runId: string };
  setGetGlobalQuietHours?(fn: () => import('@tidehand/remote-protocol').QuietHoursConfig): void;
  setOnBriefingDelivered?(
    fn: (params: {
      botId: string;
      botName: string;
      sessionId: string;
      count: number;
      title: string;
      summary: string;
      botNotificationLevel?: 'all' | 'needs_me' | 'muted';
    }) => void,
  ): void;
  startWatchers?(): void;
  dispatchWebhook?(input: Data): Promise<Data> | Data;
  wakeWait?(input: Data): Data;
  attachmentPath?(ownerOrBotId: ObjectRef | string, attachmentId: string): { path?: string; dangerous?: boolean };
  stageAttachmentBuffer?(params: { owner: ObjectRef; name: string; mimeType?: string; bytes: Buffer }): AttachmentMeta;
  readAttachmentBytes?(
    attachmentId: string,
    owner?: ObjectRef,
  ): { name: string; mimeType: string; bytes: Buffer; owner: ObjectRef };
  startComputerUseIfEnabled?(): Promise<void>;
  controlActions?: ReturnType<typeof import('../domains/control-actions').createControlActions>;
};

export interface CoreHostPlatformHooks {
  secretBackend: SecretBackend;
  fetchRuntimeAsset?: RuntimeFetch;
  powerBlocker?: PowerBlocker;
  settingsHooks?: Pick<CoreSettingsHooks, 'revealData' | 'openLoginItemsSettings' | 'notify'>;
  openExternalUrl?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<boolean>;
  showItemInFolder?: (targetPath: string) => void;
  copyToClipboard?: (text: string) => boolean;
  setBadgeCount?: (count: number) => void;
  showOpenDialog?: (options: {
    kind: 'file' | 'directory';
    multiSelections?: boolean;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string[] | undefined>;
  showSaveDialog?: (options: {
    defaultPath: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | undefined>;
  probeMacPermissions?: () => MacPermissionsSnapshot;
  probeMicPermission?: () => 'granted' | 'denied' | 'not-determined' | 'unsupported';
  requestMicPermission?: () => Promise<'granted' | 'denied' | 'unsupported'>;
  computerSafety?: CreateComputerUseOptions['safety'];
}

export interface CoreHostRemoteOptions {
  lanHost?: string;
  lanPort?: number;
  advertiseMdns?: boolean;
  trustProxy?: boolean;
  trustedProxyCidrs?: readonly string[];
  defaultRelayUrl?: string;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
}

export type CoreHostAdapters = {
  domains(
    store: Store,
    runs: Runs,
    secrets: CoreSecrets,
    track: TrackProcess,
    options?: {
      root?: string;
      browserProfileRoot?: string;
      computerOptions?: CreateComputerUseOptions;
      aclStore?: RemoteAclStore;
      onBrowserChanged?: () => void;
      onBotGroupsChanged?: () => void;
      onGroupChatChanged?: (groupChatId: string, groupSessionId?: string) => void;
      artifacts?: import('../domains/library').LibraryArtifactReader;
    },
  ): ChannelCapableDomains;
  models(store: Store, secrets: CoreSecrets, track: TrackProcess): Models;
  platform: CoreHostPlatformHooks;
  remoteOptions?: CoreHostRemoteOptions;
  appearance?: AppearanceService;
  loginItem?: LoginItemService;
  isWindowFocused?: () => boolean;
  onBehaviorChange?: (behavior: DesktopBehavior) => void;
  onLanguageChange?: (language: 'en' | 'zh-CN') => void;
  updateBackend?: UpdateBackend;
  updateHooks?: {
    beforeInstall?: (targetVersion: string) => Promise<void>;
    isMacApplicationsFolderOk?: () => boolean;
    getSystemIdle?: () => { state: 'active' | 'idle' | 'locked' | 'unknown'; idleSeconds: number };
    previousFailedVersion?: string | null;
    autoInstallSuppressed?: boolean;
    officialMirrorUrl?: string;
    policyBaseUrl?: string;
  };
  pushGatewayDeliver?: (payload: OutboundPushDispatch) => Promise<{ unregistered?: boolean } | void>;
  diagnostics?: {
    logDir: string;
    crashDumpsDir: string;
    appVersion: string;
    gitCommit?: string;
    isPackaged: boolean;
    hooks?: Partial<DiagnosticsDesktopHooks>;
  };
  telemetry?: {
    fetchImpl?: typeof fetch;
    onSyncCrashReporter?: (payload: CrashReporterSyncPayload) => void;
  };
};

const unsupportedPermissions = (): MacPermissionsSnapshot => ({
  screenRecording: 'unsupported',
  accessibility: 'unsupported',
});

/**
 * Platform-agnostic TideHand Host core (zero Electron imports).
 * Shared by Electron Desktop (`src/main/desktop/host.ts`) and headless server (`src/main/server/`).
 */
export function createCoreHost(
  root: string,
  adapters: CoreHostAdapters,
  onChange: (detail?: HostChangeDetail) => void,
  navigate: (path: string) => void,
) {
  const platform = adapters.platform;
  const fetchRuntime = platform.fetchRuntimeAsset ?? fetchRuntimeAssetNode;
  const hostLog = createLogger('lifecycle');

  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let awake = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let retentionInitTimer: ReturnType<typeof setTimeout> | undefined;
  let retentionIntervalTimer: ReturnType<typeof setInterval> | undefined;
  let recoveryPending = false;
  let unifiedInbox: UnifiedInboxDomain | undefined;
  const INBOX_WATCHED_SCOPES = new Set([
    'attention_requests',
    'attention_responses',
    'runs',
    'memory_candidates',
    'flow_optimization_suggestions',
    'follow_ups',
    'pending_briefings',
    'bot_sessions',
    'group_sessions',
    'bots',
    'flows',
    'group_chats',
    'model_connections',
    'channels',
    'schedule_occurrences',
    'workspace_watchers',
    'proactive_configs',
    'inbox_triage',
    'remote_devices',
    'browser_profiles',
    'computer_use_settings',
  ]);

  let pendingNotification = false;
  let pendingScopes = new Set<string>();
  let pendingUnscoped = false;
  let settings: ReturnType<typeof createCoreSettings>;

  const store = openWorkspace(root, (notify, scopes) => {
    pendingNotification ||= notify;
    if (scopes && scopes.length > 0) {
      for (const scope of scopes) pendingScopes.add(scope);
    } else {
      pendingUnscoped = true;
    }
    if (closed || updateTimer) return;
    updateTimer = setTimeout(() => {
      updateTimer = undefined;
      if (closed) return;
      const detail: HostChangeDetail | undefined = pendingUnscoped
        ? undefined
        : pendingScopes.size > 0
          ? { scopes: [...pendingScopes] }
          : undefined;
      pendingScopes = new Set<string>();
      pendingUnscoped = false;
      if (awake && pendingNotification) {
        pendingNotification = false;
        settings.deliver();
      }
      if (
        detail?.scopes?.some((scope) => scope === 'workspace_files' || scope === 'turn_change_sets' || scope === 'bots')
      ) {
        domains?.invalidateLibraryWorkspaceCache?.();
      }
      if (detail?.scopes?.some((scope) => scope === 'bots' || scope === 'flows')) {
        onBotGroupsChangedHook?.();
      }
      let inboxCounts: import('@tidehand/remote-protocol').UnifiedInboxCounts | undefined;
      if (unifiedInbox && (!detail?.scopes || detail.scopes.some((s) => INBOX_WATCHED_SCOPES.has(s)))) {
        try {
          inboxCounts = unifiedInbox.notifyChanged();
        } catch (err) {
          hostLog.warn('Unified inbox diff notification failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (platform.setBadgeCount && (!detail?.scopes || detail.scopes.some((s) => INBOX_WATCHED_SCOPES.has(s)))) {
        if (inboxCounts) {
          platform.setBadgeCount(inboxCounts.actionable + inboxCounts.unread);
        } else if (unifiedInbox) {
          const counts = unifiedInbox.getCounts();
          platform.setBadgeCount(counts.actionable + counts.unread);
        } else {
          const pendingAtt = store
            .list<Item & { status?: string }>('attention_requests')
            .filter((r) => r.status === 'pending').length;
          platform.setBadgeCount(pendingAtt);
        }
      }
      onChange(detail);
    }, 50);
  });

  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();

  const buildCommit = resolveMainBuildCommit({
    override: adapters.diagnostics?.gitCommit,
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
  });

  const diagnostics = createDiagnosticsService({
    root,
    logDir: adapters.diagnostics?.logDir ?? join(root, 'logs'),
    crashDumpsDir: adapters.diagnostics?.crashDumpsDir ?? join(root, 'crash-dumps'),
    store,
    appVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    gitCommit: buildCommit,
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
    hooks: {
      saveZipFile: async (defaultFileName, bytes) => {
        if (!platform.showSaveDialog) return { saved: false };
        const filePath = await platform.showSaveDialog({
          defaultPath: defaultFileName,
          filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
        });
        if (!filePath) return { saved: false };
        await writeFile(filePath, bytes, { mode: 0o600 });
        platform.showItemInFolder?.(filePath);
        return { saved: true, path: filePath };
      },
      openPath: async (targetPath) => (platform.openPath ? platform.openPath(targetPath) : false),
      openExternalUrl: async (url) => {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(parsed.href);
        return true;
      },
      copyToClipboard: (text) => (platform.copyToClipboard ? platform.copyToClipboard(text) : false),
      getEventLoopDelayMs: () => ({
        p50: Math.round(eventLoop.percentile(50) / 1e6),
        p95: Math.round(eventLoop.percentile(95) / 1e6),
        max: Math.round(eventLoop.max / 1e6),
      }),
      ...(adapters.diagnostics?.hooks ?? {}),
    },
  });

  let getLanguageForTelemetry: () => string | undefined = () => 'en';
  const telemetry = createDesktopTelemetryService({
    root,
    appVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    gitCommit: buildCommit,
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
    fetchImpl: adapters.telemetry?.fetchImpl,
    getLanguage: () => getLanguageForTelemetry(),
    getAppearance: () => {
      const snap = adapters.appearance?.getSnapshot();
      return snap ? { mode: snap.preference.mode, preset: snap.preference.themeId } : undefined;
    },
    openExternalUrl: platform.openExternalUrl
      ? async (url) => {
          const parsed = new URL(url);
          if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
          await platform.openExternalUrl!(parsed.href);
        }
      : undefined,
    onSyncCrashReporter: adapters.telemetry?.onSyncCrashReporter,
  });
  void telemetry.initialize().then(() => {
    const diagState = diagnostics.getState();
    const unclean = buildUncleanExitEvent(diagState.lastExitReport, diagState.recentCrashDumps.length);
    if (unclean) telemetry.recordEvent(unclean);
  });

  const runtime = createRuntime(store);
  const secrets = createCoreSecrets(store, platform.secretBackend);
  const processes = createProcessRegistry(store);
  const remoteAcl = createRemoteAclStore(store);
  const artifacts = createArtifacts(root, store);
  let onBotGroupsChangedHook: (() => void) | undefined;
  let onGroupChatChangedHook: ((groupChatId: string, groupSessionId?: string) => void) | undefined;

  const domains = adapters.domains(store, runtime.runs, secrets, processes.track, {
    root,
    browserProfileRoot: root,
    aclStore: remoteAcl,
    artifacts,
    onBrowserChanged: onChange,
    onBotGroupsChanged: () => onBotGroupsChangedHook?.(),
    onGroupChatChanged: (groupChatId, groupSessionId) => onGroupChatChangedHook?.(groupChatId, groupSessionId),
    computerOptions: {
      fetchAsset: fetchRuntime,
      probePermissions: platform.probeMacPermissions ?? unsupportedPermissions,
      ...(platform.computerSafety ? { safety: platform.computerSafety } : {}),
      onChange,
    },
  });

  const models = adapters.models(store, secrets, processes.track);
  domains.setCodexSearchDelegate?.((query, signal) =>
    models.searchWebWithCodex ? models.searchWebWithCodex(query, signal) : Promise.resolve(null),
  );
  runtime.configure(domains, models);

  const sideQuestion = createSideQuestion(store, models);
  const onboarding = createOnboardingDomain({
    store,
    models,
    probeColdStart: (opts) =>
      models.probeColdStart
        ? models.probeColdStart(opts)
        : Promise.resolve({
            candidates: [],
            detectedLocalReadyCount: 0,
            localImportCount: 0,
            localImportSources: [],
            probedAt: Date.now(),
          }),
    saveBot: (botInput) => domains.handlers['bots.save']!(botInput) as Data,
    saveFlow: (flowInput) => domains.handlers['flows.save']!(flowInput) as Data,
    archiveBot: (botInput) => domains.handlers['bots.archive']?.(botInput),
    archiveFlow: (flowInput) => domains.handlers['flows.archive']?.(flowInput),
    saveSchedule: (scheduleInput) => scheduler.handlers['schedules.save']!(scheduleInput) as Data,
    controlActions: domains.controlActions,
    getLanguage: () => {
      const current = settings.handlers['settings.get']({}) as Data | undefined;
      return normalizeLocale(current?.language);
    },
    onOnboardingCommitted: (kind) => {
      telemetry.recordFeatureUsed(kind === 'flow' ? 'flow' : 'bot');
    },
  });
  const dictation = createDictation(store, secrets, models, {
    root,
    fetchRuntime,
    onChange,
    probeMicPermission: platform.probeMicPermission ?? (() => 'unsupported'),
    requestMicPermission: platform.requestMicPermission ?? (async () => 'unsupported'),
  });

  const usage = createUsageService(store, {
    root,
    refreshConnectionQuota: async (connectionId, force = true) => {
      await models.handlers['models.refreshQuota']?.({ connectionId, force });
    },
    saveExportFile: async (defaultFileName, content, format) => {
      if (!platform.showSaveDialog) return { saved: false };
      const filePath = await platform.showSaveDialog({
        defaultPath: defaultFileName,
        filters: [format === 'json' ? { name: 'JSON', extensions: ['json'] } : { name: 'CSV', extensions: ['csv'] }],
      });
      if (!filePath) return { saved: false };
      await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
      platform.showItemInFolder?.(filePath);
      return { saved: true, path: filePath };
    },
  });
  usage.backfill();

  const channels = createChannels(
    store,
    runtime.runs,
    secrets,
    {
      submitBotMessage: (params) => {
        if (!domains.submitChannelMessage) throw new HostError('ACTION_UNSUPPORTED');
        return domains.submitChannelMessage(params);
      },
      respondAttention: (input) => runtime.handlers['attention.respond']?.(input),
      getAttention: (attentionId) => runtime.getAttention(attentionId),
      stageAttachmentBuffer: domains.stageAttachmentBuffer
        ? ({ botId, name, bytes, mimeType }) =>
            domains.stageAttachmentBuffer!({
              owner: { kind: 'bot', id: botId },
              name,
              bytes,
              mimeType,
            })
        : undefined,
      listRunAttachments: (runId) => {
        const seen = new Set<string>();
        const out: Array<{ id: string; name: string; mimeType: string; kind: 'image' | 'file'; bytes: number }> = [];
        const addMeta = (att: AttachmentMeta | undefined) => {
          if (!att || seen.has(att.id)) return;
          seen.add(att.id);
          out.push({
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            kind: att.kind === 'image' ? 'image' : 'file',
            bytes: att.bytes,
          });
        };
        const msg = store.get<{ id: string; attachments?: AttachmentMeta[] }>('messages', `run:${runId}`);
        for (const att of msg?.attachments ?? []) addMeta(att);
        for (const att of store.list<AttachmentMeta>('attachments')) {
          if (att.runId === runId && att.origin !== 'upload') addMeta(att);
        }
        return out;
      },
      readAttachmentBytes: domains.readAttachmentBytes
        ? (attachmentId, botId) => domains.readAttachmentBytes!(attachmentId, { kind: 'bot', id: botId })
        : undefined,
    },
    undefined,
    {
      mediaCacheRoot: join(root, 'channel-media'),
    },
  );
  domains.setChannelBridge?.(channels.outboundBridge);

  const localApi = createLocalAgentApi(store, runtime.runs, root, {
    submitBotMessage: (params) => {
      if (!domains.submitChannelMessage) throw new HostError('ACTION_UNSUPPORTED');
      return domains.submitChannelMessage(params);
    },
    startFlow: (input, origin) => {
      if (!domains.startFlowWithOrigin) throw new HostError('ACTION_UNSUPPORTED');
      return domains.startFlowWithOrigin(input, origin);
    },
    dispatchWebhook: (input) => {
      if (!domains.dispatchWebhook) throw new HostError('ACTION_UNSUPPORTED');
      return domains.dispatchWebhook(input);
    },
    wakeWait: (input) => {
      if (!domains.wakeWait) throw new HostError('ACTION_UNSUPPORTED');
      return domains.wakeWait(input);
    },
    onChange,
  });

  const remoteIdentity = createHostIdentityService(store, secrets);
  const remoteEventBus = createRemoteEventBus({ store, aclStore: remoteAcl });
  const remoteAudit = createRemoteAuditStore(store);
  const remoteLog = createLogger('remote');
  let invoke!: ReturnType<typeof createActions>;
  let remoteService!: ReturnType<typeof createRemoteService>;

  const getRemoteHostIdentity = async () => {
    const id = await remoteIdentity.ensure();
    const configuredName = store.get<{ id: string; hostName?: string }>('remote_settings', 'remote-mobile')?.hostName;
    return { hostId: id.hostId, hostName: configuredName || id.hostName };
  };

  const PUSH_GATEWAY_TIMEOUT_MS = 12_000;

  const deliverSealedPush = async (
    payload: OutboundPushDispatch,
  ): Promise<{ unregistered?: boolean; forwarded?: boolean; outcome?: string; error?: string } | void> => {
    if (adapters.pushGatewayDeliver) {
      return await adapters.pushGatewayDeliver(payload);
    }
    const remoteSettings = remoteService?.devices.getSettings();
    if (remoteSettings && (!remoteSettings.enabled || (remoteSettings.pushDeliveryMode ?? 'auto') === 'disabled')) {
      return { forwarded: false, outcome: 'disabled' };
    }

    const configuredGateway = process.env.TIDEHAND_PUSH_GATEWAY_URL?.trim();
    try {
      let endpoint: URL;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      let requestBody: Record<string, unknown>;

      if (configuredGateway) {
        if (remoteSettings?.relayMode === 'lan_only' && (remoteSettings.pushDeliveryMode ?? 'auto') === 'auto') {
          return { forwarded: false, outcome: 'lan_only_disabled' };
        }
        endpoint = new URL(configuredGateway);
        requestBody = {
          deviceId: payload.deviceId,
          platform: payload.platform,
          pushToken: payload.pushToken,
          ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
          collapseId: payload.collapseId,
          sealedPayload: payload.sealedPayload,
        };
      } else {
        const target = await remoteService?.resolvePushDeliveryTarget();
        if (!target || target.mode === 'disabled') return { forwarded: false, outcome: 'disabled' };
        if (target.mode === 'blind_proxy') {
          endpoint = new URL(target.endpointUrl);
          const identity = await remoteIdentity.ensure();
          const seed = await identity.getSeed();
          try {
            requestBody = signBlindPushDispatch(nodeCryptoProvider, seed, {
              hostId: identity.hostId,
              hostPubKey: identity.hostPubKeyB64u,
              ts: Date.now(),
              deviceId: payload.deviceId,
              platform: payload.platform,
              pushToken: payload.pushToken,
              ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
              collapseId: payload.collapseId,
              sealedPayload: payload.sealedPayload,
            }) as unknown as Record<string, unknown>;
          } finally {
            seed.fill(0);
          }
        } else {
          endpoint = new URL('/v1/push/dispatch', target.httpUrl);
          if (target.hostToken) {
            headers.authorization = `Bearer ${target.hostToken}`;
          }
          requestBody = {
            deviceId: payload.deviceId,
            platform: payload.platform,
            pushToken: payload.pushToken,
            ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
            collapseId: payload.collapseId,
            sealedPayload: payload.sealedPayload,
          };
        }
      }

      const isLoopback = isLoopbackHostname(endpoint.hostname);
      if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLoopback)) {
        return { forwarded: false, outcome: 'invalid_endpoint' };
      }

      const serializedBody = JSON.stringify(requestBody);
      let res: Response | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          res = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: serializedBody,
            signal: AbortSignal.timeout(PUSH_GATEWAY_TIMEOUT_MS),
          });
          break;
        } catch (err) {
          lastError = err;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      }
      if (!res) {
        remoteLog.warn('Sealed push gateway delivery failed', {
          deviceId: payload.deviceId,
          endpoint: endpoint.origin + endpoint.pathname,
          error: lastError,
        });
        return {
          forwarded: false,
          error: lastError instanceof Error ? lastError.message : 'PUSH_GATEWAY_TIMEOUT',
        };
      }
      if (!res.ok) {
        remoteLog.warn('Sealed push gateway rejected dispatch', {
          status: res.status,
          deviceId: payload.deviceId,
          endpoint: endpoint.origin + endpoint.pathname,
        });
        return { forwarded: false, error: `HTTP_${res.status}` };
      }
      const body = (await res.json().catch(() => null)) as {
        unregistered?: boolean;
        forwarded?: boolean;
        outcome?: string;
      } | null;
      if (body?.unregistered === true) {
        remoteLog.info('Pruned unregistered mobile push token', { deviceId: payload.deviceId });
        return { unregistered: true, forwarded: false, outcome: 'unregistered' };
      }
      if (body?.forwarded === false) {
        remoteLog.warn('Sealed push gateway accepted dispatch but did not forward to APNs/FCM', {
          deviceId: payload.deviceId,
          outcome: body.outcome ?? 'unforwarded',
          endpoint: endpoint.origin + endpoint.pathname,
        });
      }
      return {
        forwarded: body?.forwarded !== false,
        ...(body?.outcome ? { outcome: body.outcome } : {}),
      };
    } catch (error) {
      remoteLog.warn('Sealed push gateway delivery failed', { deviceId: payload.deviceId, error });
      return {
        forwarded: false,
        error: error instanceof Error ? error.message : 'PUSH_DELIVERY_FAILED',
      };
    }
  };

  const remotePush = createRemotePushService({
    store,
    secrets,
    aclStore: remoteAcl,
    getHostIdentity: getRemoteHostIdentity,
    isDesktopFocusedAndActive: () => adapters.isWindowFocused?.() ?? false,
    getPushNotificationLevel: () => remoteService?.devices.getSettings().pushNotificationLevel ?? 'needs_me',
    deliverToGateway: deliverSealedPush,
  });

  const ACTIVE_RUN_STATUSES = ['running', 'queued', 'preparing', 'dispatching'] as const;
  const UPDATE_BLOCKING_RUN_STATUSES = [
    'running',
    'queued',
    'preparing',
    'dispatching',
    'waiting_approval',
    'waiting_input',
    'cancelling',
  ] as const;
  const EXECUTING_RUN_STATUSES = ['running', 'preparing', 'dispatching'] as const;

  const countActiveRuns = () => countRunsByStatuses(store, ACTIVE_RUN_STATUSES);
  const countUpdateBlockingRuns = () => countRunsByStatuses(store, UPDATE_BLOCKING_RUN_STATUSES);
  const countExecutingRuns = () => countRunsByStatuses(store, EXECUTING_RUN_STATUSES);

  let runPowerBlockerId: number | undefined;
  const releaseRunPowerBlocker = () => {
    if (runPowerBlockerId === undefined || !platform.powerBlocker) return;
    try {
      if (platform.powerBlocker.isStarted(runPowerBlockerId)) {
        platform.powerBlocker.stop(runPowerBlockerId);
      }
    } catch {
      // Ignore power blocker errors in headless/test runs.
    }
    runPowerBlockerId = undefined;
  };
  const reconcileRunPowerBlocker = () => {
    if (!platform.powerBlocker) return;
    const preventSleep = settings?.getBehavior().preventSleepDuringRuns ?? true;
    const shouldHold = !closed && awake && preventSleep && countExecutingRuns() > 0;
    if (shouldHold) {
      try {
        if (runPowerBlockerId === undefined || !platform.powerBlocker.isStarted(runPowerBlockerId)) {
          runPowerBlockerId = platform.powerBlocker.start('prevent-app-suspension');
        }
      } catch {
        // Ignore power blocker errors in headless/test runs.
      }
    } else {
      releaseRunPowerBlocker();
    }
  };

  const defaultRelayEnvUrl =
    adapters.remoteOptions?.defaultRelayUrl?.trim() ||
    (process.env.TIDEHAND_DEFAULT_RELAY_URL || process.env.TIDEHAND_RELAY_URL)?.trim();
  const officialRelayAllowed =
    adapters.diagnostics?.isPackaged === true && process.env.TIDEHAND_DISABLE_DEFAULT_RELAY !== '1';
  const resolvedDefaultRelayUrl = defaultRelayEnvUrl || (officialRelayAllowed ? DEFAULT_RELAY_HTTP_URL : undefined);
  const defaultRelayEnvToken = process.env.TIDEHAND_DEFAULT_RELAY_TOKEN?.trim();
  const envRelayConfig =
    defaultRelayEnvUrl && defaultRelayEnvToken
      ? {
          httpUrl: defaultRelayEnvUrl,
          wsUrl: defaultRelayEnvUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/v1/ws',
          hostToken: defaultRelayEnvToken,
        }
      : undefined;

  const remoteGateway = createRemoteGateway({
    store,
    aclStore: remoteAcl,
    hostVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    hostCommit: buildCommit,
    minClientVersion: MIN_SUPPORTED_MOBILE_VERSION,
    stagingRoot: root,
    pushService: remotePush,
    audit: remoteAudit,
    readArtifactBytes: (runId, artifactId) => {
      const { artifact, bytes } = artifacts.read(artifactId, runId);
      const { mimeType } = classifyAttachment(artifact.name);
      return { name: artifact.name, mimeType, bytes };
    },
    readAttachmentBytes: domains.readAttachmentBytes
      ? (attachmentId, owner) => domains.readAttachmentBytes!(attachmentId, owner)
      : undefined,
    getHostIdentity: getRemoteHostIdentity,
    getLanHints: () => remoteService?.getActiveLanHints() ?? [],
    getOverlayHints: (policy) => (isOwnerPolicy(policy) ? (remoteService?.getActiveOverlayHints() ?? []) : []),
    isEnabled: () => store.get<{ id: string; enabled?: boolean }>('remote_settings', 'remote-mobile')?.enabled === true,
    invokeHostAction: (action, input) => invoke(action, input),
    stageAttachmentBuffer: domains.stageAttachmentBuffer
      ? (params) => domains.stageAttachmentBuffer!(params)
      : undefined,
    eventBus: remoteEventBus,
  });

  onBotGroupsChangedHook = () => {
    remoteGateway.bumpSyncRevision();
    remoteEventBus.emitSidebarChanged();
  };
  onGroupChatChangedHook = (groupChatId, groupSessionId) => {
    remoteGateway.bumpSyncRevision();
    remoteEventBus.emitGroupSessionsChanged(groupChatId, groupSessionId);
  };

  const desktopTestBuild = isDesktopTestBuild({
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
    appVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version,
    env: process.env,
  });

  remoteService = createRemoteService({
    store,
    secrets,
    aclStore: remoteAcl,
    getIdentity: () => remoteIdentity.ensure(),
    gateway: remoteGateway,
    pushService: remotePush,
    audit: remoteAudit,
    powerBlocker: platform.powerBlocker,
    lanHost: adapters.remoteOptions?.lanHost,
    lanPort: adapters.remoteOptions?.lanPort,
    advertiseMdns: adapters.remoteOptions?.advertiseMdns,
    trustProxy: adapters.remoteOptions?.trustProxy,
    trustedProxyCidrs: adapters.remoteOptions?.trustedProxyCidrs,
    resolveSystemProxy: adapters.remoteOptions?.resolveSystemProxy,
    localRelayDataDir: join(root, 'local-relay'),
    testEntryEnabled: desktopTestBuild,
    ...(resolvedDefaultRelayUrl ? { defaultRelayUrl: resolvedDefaultRelayUrl } : {}),
    ...(envRelayConfig ? { relayConfig: envRelayConfig } : {}),
    hasActiveRuns: () => countActiveRuns() > 0,
    listPublicWebhookEndpoints: () => domains.listPublicWebhookEndpoints?.() ?? [],
    dispatchWebhook: (input) => {
      if (!domains.dispatchWebhook) throw new HostError('ACTION_UNSUPPORTED');
      return domains.dispatchWebhook(input);
    },
    onChange,
  });

  domains.setWebhookRelayBridge?.({
    getHostId: async () => (await remoteIdentity.ensure()).hostId,
    getPublicRelayStatus: () => remoteService.getPublicWebhookRelayStatus(),
    onPublicEndpointsChanged: () => {
      void remoteService.syncPublicWebhooks().catch(() => undefined);
    },
    onPublicEndpointDeleted: (endpointId) => {
      void remoteService.deletePublicWebhook(endpointId).catch(() => undefined);
    },
  });

  const updatesLog = createLogger('updates');
  const updates = createUpdateService({
    store,
    currentVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
    getActiveRunCount: countUpdateBlockingRuns,
    getActiveFileTransferCount: () => remoteGateway.transfers.activeTransferCount(),
    getActiveRuntimeDownloadCount: () =>
      (models.activeRuntimeDownloadCount?.() ?? 0) + (dictation.isDownloading() ? 1 : 0),
    isRemoteInteractiveActive: () => {
      const connected = new Set<string>([
        ...(remoteService.lanServer?.activeDeviceIds() ?? []),
        ...(remoteService.relayClient?.activeDeviceIds() ?? []),
      ]);
      return connected.size > 0;
    },
    isMacApplicationsFolderOk: adapters.updateHooks?.isMacApplicationsFolderOk,
    getSystemIdle: adapters.updateHooks?.getSystemIdle,
    beforeInstall: adapters.updateHooks?.beforeInstall,
    previousFailedVersion: adapters.updateHooks?.previousFailedVersion,
    autoInstallSuppressed: adapters.updateHooks?.autoInstallSuppressed,
    officialMirrorUrl: adapters.updateHooks?.officialMirrorUrl,
    policyBaseUrl: adapters.updateHooks?.policyBaseUrl,
    openExternalUrl: async (url) => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
      if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await platform.openExternalUrl(parsed.href);
    },
    backend: adapters.updateBackend,
    onChange,
    onLog: (level, message, data) => {
      if (level === 'error') updatesLog.error(message, data);
      else if (level === 'warn') updatesLog.warn(message, data);
      else updatesLog.info(message, data);
    },
  });

  runtime.onAttention({
    onCreated: (record) => {
      channels.onAttentionCreated(record);
      remoteEventBus.emitAttention('attention.created', record as unknown as Data);
      if (record.kind === 'approval' || record.kind === 'input') {
        void remotePush
          .onAttentionCreated({
            id: record.id,
            runId: record.runId,
            kind: record.kind,
            details: (record.details ?? {}) as Data,
          })
          .catch((error) => {
            remoteLog.warn('Failed to dispatch sealed attention push', { attentionId: record.id, error });
          });
      }
    },
    onSettled: (record) => {
      channels.onAttentionSettled(record);
      remoteEventBus.emitAttention('attention.settled', record as unknown as Data);
      remotePush.onAttentionSettled(record.id);
    },
  });

  runtime.onEvent((event, run) => {
    if (
      run.request.executor.kind === 'bot' &&
      typeof run.request.target.sessionId === 'string' &&
      (((event.type === 'queued' || event.type === 'started') && run.request.origin?.kind !== 'channel') ||
        event.type === 'steer_injected')
    ) {
      channels.notifyNonImSessionActivity(run.request.target.sessionId);
    }
    remoteEventBus.emitRunEvent(event.runId, event.seq, event.type, event.payload);
    if (run.request.trigger === 'group_message' && run.request.target.groupChatId && event.type === 'settled') {
      remoteEventBus.emitGroupSessionsChanged(run.request.target.groupChatId, run.request.target.groupSessionId);
    } else if (run.request.executor.kind === 'bot' && event.type === 'settled') {
      remoteEventBus.emitBotSessionsChanged(run.request.executor.id, run.request.target.sessionId);
      if (run.request.trigger === 'object_call' && run.request.origin?.asyncTask === true) {
        const caller = run.request.origin.caller as { kind?: string; id?: string } | undefined;
        const parentSessionId =
          typeof run.request.origin.parentSessionId === 'string' ? run.request.origin.parentSessionId : undefined;
        if (caller?.kind === 'bot' && typeof caller.id === 'string' && caller.id) {
          remoteEventBus.emitBotSessionsChanged(caller.id, parentSessionId);
        }
      }
    } else if (run.request.executor.kind === 'flow' && (event.type === 'started' || event.type === 'settled')) {
      remoteEventBus.emitFlowsOverview('flow.run.changed', {
        flowId: run.request.executor.id,
        runId: run.id,
        status: run.status,
      });
    }
    if (event.type === 'started' || event.type === 'settled') {
      remoteService.reconcilePowerBlocker();
      reconcileRunPowerBlocker();
    }
  });

  let settledRunsCountForTelemetry = 0;
  runtime.onSettled((run) => {
    settledRunsCountForTelemetry += 1;
    usage.onRunSettled(run);
    for (const ev of buildRunHealthEvents(run)) {
      telemetry.recordEvent(ev);
    }
    telemetry.recordActivity('running');
    if (run.request.executor.kind === 'bot') {
      telemetry.recordFeatureUsed('bot');
      if (run.request.trigger === 'bot_message' || run.request.trigger === 'group_message') {
        telemetry.recordOnboardingStep('first_turn_sent');
      }
    } else if (run.request.executor.kind === 'flow') {
      telemetry.recordFeatureUsed('flow');
    }
    if (run.request.trigger === 'group_message') {
      telemetry.recordFeatureUsed('groupChat');
    }
    if (isProactiveRun(run)) {
      telemetry.recordFeatureUsed('proactiveTrigger');
    }
    for (const step of run.steps ?? []) {
      if (step.kind !== 'tool') continue;
      const cat = classifyToolCategory(step);
      if (cat === 'mcp') telemetry.recordFeatureUsed('mcp');
      else if (cat === 'skill') telemetry.recordFeatureUsed('skill');
    }
    if (run.startedAt && run.endedAt && run.endedAt >= run.startedAt) {
      diagnostics.trace.record({
        category: 'run',
        name: `${run.request.executor.kind}:${run.request.trigger}`,
        durationMs: run.endedAt - run.startedAt,
        ok: run.status === 'succeeded' || run.status === 'partial',
        errorCode: run.error,
      });
    }
    channels.onRunSettled(run);
    const flowRecord =
      run.request.executor.kind === 'flow'
        ? store.get<{ id: string; name?: string; notifyPolicy?: FlowNotifyPolicy }>('flows', run.request.executor.id)
        : undefined;
    const botRecord =
      run.request.executor.kind === 'bot'
        ? store.get<{ id: string; name?: string; notificationLevel?: 'all' | 'needs_me' | 'muted' }>(
            'bots',
            run.request.executor.id,
          )
        : undefined;
    const quietHours = settings?.getQuietHours?.();
    const decision = evaluateRunNotification(run, {
      flowNotifyPolicy: flowRecord?.notifyPolicy,
      botNotificationLevel: botRecord?.notificationLevel,
      quietHours,
    });
    if (decision.deliver && (run.status === 'succeeded' || run.status === 'failed' || run.status === 'partial')) {
      const groupRecord = run.request.target.groupChatId
        ? store.get<{ id: string; name?: string }>('group_chats', run.request.target.groupChatId)
        : undefined;
      const entityName =
        groupRecord?.name ||
        flowRecord?.name ||
        botRecord?.name ||
        (run.request.executor.kind === 'flow' ? 'Flow' : 'BOT');
      const failureText =
        run.status === 'failed' && typeof run.error === 'string' && run.error.trim()
          ? run.error.trim().slice(0, 180)
          : undefined;
      void remotePush
        .onRunSettled({
          runId: run.id,
          sessionId: run.request.target.sessionId,
          groupChatId: run.request.target.groupChatId,
          groupSessionId: run.request.target.groupSessionId,
          groupRoundId: run.request.target.groupRoundId,
          entityName,
          status: run.status,
          summary: typeof run.text === 'string' && run.text.trim() ? run.text.trim().slice(0, 180) : failureText,
          noUpdate: run.result?.noUpdate === true,
          isProactive: isProactiveRun(run),
          botNotificationLevel: botRecord?.notificationLevel,
          urgent: run.request.origin?.urgent === true || run.result?.proactiveUrgent === true,
          quietHours,
        })
        .catch((error) => {
          remoteLog.warn('Failed to dispatch sealed run push', { runId: run.id, error });
        });
    }
  });

  const providerImport = createProviderImport(async () => {
    if (!platform.showOpenDialog) return undefined;
    const paths = await platform.showOpenDialog({
      kind: 'file',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    return paths?.[0];
  }, models.handlers['models.saveConnection']);

  const scheduler = createScheduler(store, runtime, domains);
  domains.setCompactionSummarizer?.(async ({ botId, selection, messages, instructions }) => {
    const promptMessages = buildCompactionPrompt(messages, instructions);
    const ephemeralId = `compact:${botId}:${Date.now()}`;
    const signal = AbortSignal.timeout(45_000);
    let streamed = '';
    const result = await models.execute({
      run: {
        id: ephemeralId,
        request: {
          requestId: ephemeralId,
          trigger: 'memory_review',
          executor: { kind: 'bot', id: botId },
          target: {},
          input: {},
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection,
        messages: promptMessages,
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: { semanticCompaction: true },
      },
      signal,
      attempt: () => `attempt:${ephemeralId}`,
      delta: (chunk) => {
        streamed += chunk;
      },
      phase: () => {},
      callTool: async () => {
        throw new HostError('COMPACTION_TOOLS_DISABLED');
      },
      ask: async () => {
        throw new HostError('COMPACTION_INTERACTION_DISABLED');
      },
    });
    const text = (result.text ?? streamed).trim();
    return text || undefined;
  });
  domains.setScheduleChangeHook?.((scheduleId, exemptRunId) => scheduler.onExternalChange(scheduleId, exemptRunId));
  domains.setScheduleRunNowHook?.(
    (scheduleId, requestId) =>
      scheduler.handlers['schedules.runNow']({ scheduleId, requestId }) as { id?: string; runId?: string },
  );

  settings = createCoreSettings(root, store, () => awake, navigate, {
    loginItem: adapters.loginItem,
    onBehaviorChange(behavior) {
      reconcileRunPowerBlocker();
      domains.setEngineeringCapabilities?.({ ssh: behavior.sshEnabled !== false, android: false });
      adapters.onBehaviorChange?.(behavior);
    },
    onLanguageChange(language) {
      adapters.onLanguageChange?.(language);
    },
    ...platform.settingsHooks,
  });
  domains.setEngineeringCapabilities?.({ ssh: settings.getBehavior().sshEnabled !== false, android: false });
  getLanguageForTelemetry = () => settings.getLanguage();
  domains.setGetGlobalQuietHours?.(() => settings.getQuietHours());
  domains.setOnBriefingDelivered?.((info) => {
    if (info.botNotificationLevel === 'muted') return;
    const key = `briefing:${info.botId}:${Date.now()}`;
    settings.notifyBriefing({
      key,
      botId: info.botId,
      sessionId: info.sessionId,
      title: `${info.botName} · ${info.title}`,
      body: info.summary,
    });
    void remotePush
      .onRunSettled({
        runId: key,
        sessionId: info.sessionId,
        entityName: info.botName,
        status: 'succeeded',
        summary: `${info.title}: ${info.summary}`.slice(0, 180),
        isProactive: true,
        botNotificationLevel: info.botNotificationLevel,
        quietHours: settings.getQuietHours(),
      })
      .catch(() => {});
  });
  domains.startWatchers?.();

  domains.setSettingsBridge?.({
    ...(adapters.appearance
      ? {
          getAppearance: () => adapters.appearance!.getSnapshot(),
          updateAppearance: (patch) =>
            adapters.appearance!.handlers['appearance.update']({ patch }) as ReturnType<
              AppearanceService['getSnapshot']
            >,
          resetAppearance: () =>
            adapters.appearance!.handlers['appearance.reset']({}) as ReturnType<AppearanceService['getSnapshot']>,
        }
      : {}),
    getDesktopSettings: () => settings.snapshot(),
    setLanguage: (language, expectedVersion) => settings.applyLanguage(language, expectedVersion),
    updateNotifications: (patch, expectedVersion) => settings.updateNotifications(patch, expectedVersion),
    updateShortcuts: (shortcuts, merge, expectedVersion) => settings.updateShortcuts(shortcuts, merge, expectedVersion),
    updateBehavior: (patch, expectedVersion) => settings.updateBehavior(patch, expectedVersion),
    resetDesktopSection: (section, expectedVersion) => settings.resetSection(section, expectedVersion),
    listModelsRedacted: (): RedactedModelSummary => {
      const raw = (models.handlers['models.list']?.({}) ?? {}) as Data;
      const connections = Array.isArray(raw.connections)
        ? (raw.connections as Data[]).map((conn) => ({
            id: String(conn.id ?? ''),
            name: String(conn.name ?? ''),
            provider: String(conn.provider ?? ''),
            ...(typeof conn.harness === 'string' ? { harness: conn.harness } : {}),
            enabled: conn.enabled !== false,
            models: Array.isArray(conn.models)
              ? (conn.models as Data[]).slice(0, 50).map((m) => ({
                  id: String(m.id ?? ''),
                  ...(typeof m.name === 'string' ? { name: m.name } : {}),
                }))
              : [],
          }))
        : [];
      const routes = Array.isArray(raw.routes)
        ? (raw.routes as Data[]).map((route) => ({
            id: String(route.id ?? ''),
            name: String(route.name ?? ''),
            kind: String(route.kind ?? 'modelRoute'),
          }))
        : [];
      const defaultSelection =
        raw.defaultSelection && typeof raw.defaultSelection === 'object'
          ? (raw.defaultSelection as RedactedModelSummary['defaultSelection'])
          : undefined;
      return { connections, routes, ...(defaultSelection ? { defaultSelection } : {}) };
    },
  });

  let session: Promise<void> | undefined;
  let awakeEpoch = 0;
  const pendingLoginUrls = new Map<string, { expiresAt: number; kind: 'model' | 'mcp' }>();

  function rememberExternalAuthUrl(url: unknown, kind: 'model' | 'mcp') {
    if (typeof url !== 'string') return;
    const now = Date.now();
    for (const [key, entry] of pendingLoginUrls) if (entry.expiresAt <= now) pendingLoginUrls.delete(key);
    pendingLoginUrls.set(url, { expiresAt: now + (kind === 'mcp' ? 600_000 : 300_000), kind });
  }
  async function login(input: Data) {
    const result = (await models.handlers['models.login']?.(input)) as Data | undefined;
    rememberExternalAuthUrl(result?.authUrl, 'model');
    return result;
  }
  async function startOAuth(input: Data) {
    const result = (await models.handlers['models.startOAuth']?.(input)) as Data | undefined;
    rememberExternalAuthUrl(result?.authUrl, 'model');
    rememberExternalAuthUrl(result?.verificationUrl, 'model');
    return result;
  }
  async function oauthStatus(input: Data) {
    const result = (await models.handlers['models.oauthStatus']?.(input)) as Data | undefined;
    rememberExternalAuthUrl(result?.authUrl, 'model');
    rememberExternalAuthUrl(result?.verificationUrl, 'model');
    return result;
  }
  async function startMcpOAuth(input: Data) {
    const result = (await domains.handlers['tools.oauthStart']?.(input)) as Data | undefined;
    rememberExternalAuthUrl(result?.authorizeUrl, 'mcp');
    return result;
  }

  unifiedInbox = createUnifiedInbox({
    store,
    adapters: {
      getBrowserTakeovers: (): BrowserTakeoverSnapshot[] => {
        try {
          const list = domains.handlers['browser.profiles.list']?.({});
          if (!Array.isArray(list)) return [];
          const out: BrowserTakeoverSnapshot[] = [];
          for (const entry of list as Array<Record<string, unknown>>) {
            if (entry?.humanTakeover !== true) continue;
            const profileKey =
              typeof entry.key === 'string' && entry.key
                ? entry.key
                : entry.isDefault === true
                  ? 'default'
                  : typeof entry.id === 'string' && entry.id
                    ? `named:${entry.id}`
                    : '';
            if (!profileKey) continue;
            out.push({
              profileKey,
              profileName: typeof entry.name === 'string' && entry.name ? entry.name : profileKey,
              by: 'user',
              updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : undefined,
            });
          }
          return out;
        } catch {
          return [];
        }
      },
      getCuaPermissions: (): CuaPermissionSnapshot | undefined => {
        try {
          const view = domains.handlers['computer.settings']?.({}) as
            | { enabled?: boolean; permissions?: { screenRecording?: string; accessibility?: string } }
            | undefined;
          if (!view || view.enabled !== true) return undefined;
          return {
            enabled: true,
            screenRecording: view.permissions?.screenRecording,
            accessibility: view.permissions?.accessibility,
          };
        } catch {
          return undefined;
        }
      },
      getPendingPairings: (): PendingPairingSnapshot[] => {
        try {
          const pending = remoteService.listPendingPairings?.();
          return Array.isArray(pending) ? (pending as PendingPairingSnapshot[]) : [];
        } catch {
          return [];
        }
      },
      authorize: {
        canReadItem(principalId, item) {
          if (principalId === OWNER_PRINCIPAL_ID) return true;
          const policy = remoteAcl.resolvePolicy(principalId);
          if (isOwnerPolicy(policy)) return true;
          if (item.availability === 'host_local_only') return false;
          if (item.kind === 'memory_candidate' || item.kind === 'flow_optimization') return false;
          if (item.entity.kind === 'system') return false;
          if (item.entity.kind === 'bot') {
            const mode = getBotGrantMode(policy, item.entity.id);
            if (!isBotReadable(mode)) return false;
            if (item.entity.sessionId) {
              const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                'bot_sessions',
                item.entity.sessionId,
              );
              return Boolean(sess && canAccessSession(policy, mode, sess));
            }
            return true;
          }
          if (item.entity.kind === 'flow') {
            return getFlowGrantMode(policy, item.entity.id) !== 'none';
          }
          if (item.entity.kind === 'group') {
            const mode = getGroupGrantMode(policy, item.entity.id);
            if (!isGroupReadable(mode)) return false;
            const gc = store.get<Item & { memberBotIds?: string[] }>('group_chats', item.entity.id);
            if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
            if (item.entity.sessionId) {
              const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                'group_sessions',
                item.entity.sessionId,
              );
              return Boolean(sess && canAccessGroupSession(policy, mode, sess));
            }
            return true;
          }
          return false;
        },
        canActOnItem(principalId, action, item) {
          if (principalId === OWNER_PRINCIPAL_ID) return true;
          const policy = remoteAcl.resolvePolicy(principalId);
          if (isOwnerPolicy(policy)) return true;
          if (!this.canReadItem(principalId, item)) return false;
          if (action === 'apply_memory' || action === 'reject_memory') return false;
          if (action === 'dismiss') return true;
          if (action === 'retry_run') {
            if (item.kind === 'failed_flow_run') {
              return getFlowGrantMode(policy, item.entity.id) === 'run';
            }
            if (item.kind === 'failed_bot_turn') {
              const mode = getBotGrantMode(policy, item.entity.id);
              if (!isBotWritable(mode)) return false;
              const sess = item.entity.sessionId
                ? store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                    'bot_sessions',
                    item.entity.sessionId,
                  )
                : undefined;
              return Boolean(sess && canWriteSession(policy, mode, sess));
            }
            return false;
          }
          if (action === 'close_follow_up' || action === 'dismiss_proactive') {
            const mode = getBotGrantMode(policy, item.entity.id);
            if (!isBotWritable(mode)) return false;
            if (item.entity.sessionId) {
              const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                'bot_sessions',
                item.entity.sessionId,
              );
              return Boolean(sess && canWriteSession(policy, mode, sess));
            }
            return true;
          }
          return false;
        },
        canAccessUnreadSession(principalId, entityKind, entityId, sessionId) {
          if (principalId === OWNER_PRINCIPAL_ID) return true;
          const policy = remoteAcl.resolvePolicy(principalId);
          if (isOwnerPolicy(policy)) return true;
          if (entityKind === 'bot') {
            const mode = getBotGrantMode(policy, entityId);
            if (!isBotReadable(mode)) return false;
            const sess = store.get<
              Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
            >('bot_sessions', sessionId);
            return Boolean(sess && sess.botId === entityId && canAccessSession(policy, mode, sess));
          }
          const mode = getGroupGrantMode(policy, entityId);
          if (!isGroupReadable(mode)) return false;
          const gc = store.get<Item & { memberBotIds?: string[] }>('group_chats', entityId);
          if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
          const sess = store.get<
            Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
          >('group_sessions', sessionId);
          return Boolean(sess && sess.groupChatId === entityId && canAccessGroupSession(policy, mode, sess));
        },
      },
      invokeAction: async (action, input) => {
        const res = await invoke(action, input);
        if (!res.ok) throw new HostError(res.error.code, res.error.details);
        return res.value;
      },
      warn: (message, details) => hostLog.warn(message, details),
    },
  });

  unifiedInbox.subscribe({
    onChanged: (event) => {
      remoteEventBus.emitInboxChanged({
        revision: event.revision,
        counts: event.counts as unknown as Record<string, unknown>,
        changedIds: event.changedIds,
        removedIds: event.removedIds,
      });
    },
  });
  // Prime restart-safe baseline immediately so pre-existing items do not re-fire notifications.
  unifiedInbox.notifyChanged();

  const overviewLogger = createLogger('settings-overview');
  const settingsOverview = createSettingsOverviewService({
    getModelsDirectory: () => models.handlers['models.list']?.({}) as Data | undefined,
    getRuntimesInventory: async () =>
      (await models.handlers['models.runtimesInventory']?.({ checkUpdates: false })) as
        | import('../../shared/model-runtimes').RuntimesInventoryResponse
        | undefined,
    getChannels: () => channels.handlers['channels.list']?.({}) as Data[] | undefined,
    getWebhooks: () => domains.handlers['webhooks.list']?.({}) as Data[] | undefined,
    getRemoteState: async () => (await remoteService.handlers['remote.getState']?.({})) as Data | undefined,
    getMcpServers: () => domains.handlers['tools.list']?.({}) as Data[] | undefined,
    getSkills: () => domains.handlers['skills.list']?.({}) as Data[] | undefined,
    getApprovalRules: () => domains.handlers['approvalRules.list']?.({}) as Data[] | undefined,
    getBrowserSettings: () => domains.handlers['browser.settings']?.({}) as Data | undefined,
    getComputerUseSettings: () => domains.handlers['computer.settings']?.({}) as Data | undefined,
    getUpdatesState: () => updates.handlers['updates.getState']?.({}) as Data | undefined,
    getDesktopSettings: () => settings.handlers['settings.get']?.({}) as Data | undefined,
    getBots: () => domains.handlers['bots.list']?.({}) as Data[] | undefined,
    getGroupChats: () => domains.handlers['groupChats.list']?.({}) as Data[] | undefined,
    getFlows: () => domains.handlers['flows.list']?.({}) as Data[] | undefined,
    getSchedules: () => scheduler.handlers['schedules.list']?.({}) as Data | undefined,
    getUsage7d: async () =>
      (await usage.handlers['usage.dashboard']?.({
        range: '7d',
        metric: 'tokens',
        groupBy: 'model',
        limit: 0,
        offset: 0,
      })) as import('../../shared/usage').UsageDashboardDto | undefined,
    getAppVersion: () => ({
      version: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
      gitCommit: buildCommit,
    }),
    onWarn: (domain, error) => {
      overviewLogger.warn(`Settings overview domain failed: ${domain}`, {
        domain,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  invoke = createActions(
    {
      ...runtime.handlers,
      ...domains.handlers,
      ...unifiedInbox.handlers,
      'remote.switchOfferRespond': (input) => unifiedInbox!.handlers['runs.respondSwitchOffer']!(input),
      ...onboarding.handlers,
      ...sideQuestion.handlers,
      ...dictation.handlers,
      ...channels.handlers,
      ...localApi.handlers,
      ...remoteService.handlers,
      ...updates.handlers,
      ...models.handlers,
      'models.saveConnection': async (input) => {
        const saved = await models.handlers['models.saveConnection']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.connectFreeOpenCode': async (input) => {
        const saved = await models.handlers['models.connectFreeOpenCode']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.connectLocalCodex': async (input) => {
        const saved = await models.handlers['models.connectLocalCodex']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.connectLocalClaude': async (input) => {
        const saved = await models.handlers['models.connectLocalClaude']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.connectLocalAntigravity': async (input) => {
        const saved = await models.handlers['models.connectLocalAntigravity']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.disconnect': async (input) => {
        const result = await models.handlers['models.disconnect']!(input);
        models.invalidateColdStartProbe?.();
        return result;
      },
      'models.commitOAuthConnection': async (input) => {
        const saved = await models.handlers['models.commitOAuthConnection']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.connectClaudeSetupToken': async (input) => {
        const saved = await models.handlers['models.connectClaudeSetupToken']!(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'remote.openDesktopSettings': (input) => {
        const route =
          typeof input.route === 'string' && input.route.startsWith('settings/') ? input.route : 'settings/models';
        navigate(route);
        return { opened: true, route };
      },
      'remote.decidePairing': async (input) => {
        const res = await remoteService.handlers['remote.decidePairing']!(input);
        if (input.approve === true) {
          telemetry.recordOnboardingStep('mobile_paired');
          telemetry.recordFeatureUsed('remoteMobile');
        }
        return res;
      },
      ...usage.handlers,
      ...diagnostics.handlers,
      ...telemetry.handlers,
      'models.previewProviderImport': providerImport.preview,
      'models.commitProviderImport': async (input) => {
        const saved = await providerImport.save(input);
        models.invalidateColdStartProbe?.();
        telemetry.recordOnboardingStep('model_configured');
        return saved;
      },
      'models.cancelProviderImport': providerImport.cancel,
      ...scheduler.handlers,
      ...settings.handlers,
      ...settingsOverview.handlers,
      ...(adapters.appearance?.handlers ?? {}),
      'settings.get': (input) => ({ ...(settings.handlers['settings.get'](input) as Data), recoveryPending }),
      'models.login': login,
      'models.startOAuth': startOAuth,
      'models.oauthStatus': oauthStatus,
      'tools.oauthStart': startMcpOAuth,
      'apps.openDocs': async (input) => {
        const link = typeof input.id === 'string' ? findAppCatalogEntry(input.id)?.docsUrl : undefined;
        if (!link || new URL(link).protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(link);
      },
      'apps.openMacAutomation': async () => {
        if (process.platform !== 'darwin' || !platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation');
        return { opened: true };
      },
      'apps.openMacPrivacy': async (input) => {
        if (process.platform !== 'darwin' || !platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        const area = typeof input.area === 'string' ? input.area : 'automation';
        const paneMap: Record<string, string> = {
          automation: 'Privacy_Automation',
          screen: 'Privacy_ScreenCapture',
          accessibility: 'Privacy_Accessibility',
          microphone: 'Privacy_Microphone',
        };
        const pane = paneMap[area];
        if (!pane) throw new HostError('INVALID_FIELD', { field: 'area' });
        await platform.openExternalUrl(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
        return { opened: true, area };
      },
      'models.openProviderDocs': async (input) => {
        const link = typeof input.id === 'string' ? providerPreset(input.id)?.docsUrl : undefined;
        if (!link || new URL(link).protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(link);
      },
      'links.open': async (input) => {
        const entry = typeof input.url === 'string' ? pendingLoginUrls.get(input.url) : undefined;
        if (!entry || entry.expiresAt <= Date.now()) {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        const url = new URL(input.url as string);
        if (entry.kind === 'mcp') {
          const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
          if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
            throw new HostError('LINK_NOT_ALLOWED');
          }
        } else if (
          url.protocol !== 'https:' ||
          url.port ||
          url.username ||
          url.password ||
          !oauthAllowedHosts.has(url.hostname)
        ) {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(url.href);
      },
      'settings.diagnostics': () => ({
        version: process.versions.electron ?? 'headless',
        node: process.versions.node,
        architecture: process.arch,
        eventLoopP95Ms: Math.round(eventLoop.percentile(95) / 1e6),
        eventLoopMaxMs: Math.round(eventLoop.max / 1e6),
      }),
      'files.select': async (input) => {
        if (!platform.showOpenDialog) throw new HostError('ACTION_UNSUPPORTED');
        const paths = await platform.showOpenDialog({
          kind: input.kind === 'directory' ? 'directory' : 'file',
        });
        return paths?.[0];
      },
      'bots.revealWorkspace': async (input) => {
        if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
        if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
        const bot = store.get<{ id: string; workspacePath?: string }>('bots', input.botId.trim());
        if (!bot) throw new HostError('BOT_NOT_FOUND');
        if (!bot.workspacePath) throw new HostError('WORKSPACE_NOT_BOUND');
        const { existsSync, statSync } = await import('node:fs');
        if (!existsSync(bot.workspacePath) || !statSync(bot.workspacePath).isDirectory()) {
          throw new HostError('INVALID_DIRECTORY');
        }
        await platform.openPath(bot.workspacePath);
        return { revealed: true };
      },
      'files.selectMultiple': async () => {
        if (!platform.showOpenDialog) throw new HostError('ACTION_UNSUPPORTED');
        return (await platform.showOpenDialog({ kind: 'file', multiSelections: true })) ?? [];
      },
      'files.saveText': async (input) => {
        if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
        const rawName = typeof input.defaultName === 'string' ? input.defaultName : 'export.md';
        const safeName = rawName.replace(/[/\\\0]/g, '_').slice(0, 120) || 'export.md';
        const content = typeof input.content === 'string' ? input.content : '';
        if (Buffer.byteLength(content, 'utf8') > 20_000_000) throw new HostError('FILE_TOO_LARGE');
        const filePath = await platform.showSaveDialog({ defaultPath: safeName });
        if (!filePath) return { saved: false };
        await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
        return { saved: true, path: filePath };
      },
      'mcpApps.registerView': (input) => {
        if (typeof input.html !== 'string') throw new HostError('MCP_RESOURCE_UNAVAILABLE');
        return registerMcpAppView(input.html);
      },
      'artifactSandbox.registerView': (input) => {
        if (typeof input.html !== 'string') throw new HostError('ARTIFACT_UNAVAILABLE');
        const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
        return registerArtifactView(input.html, themeCss);
      },
      'artifactSandbox.openLink': async (input) => {
        if (typeof input.url !== 'string') throw new HostError('LINK_NOT_ALLOWED');
        let parsed: URL;
        try {
          parsed = new URL(input.url);
        } catch {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(parsed.href);
        return { opened: true };
      },
      'mcpApps.openLink': async (input) => {
        if (typeof input.url !== 'string') throw new HostError('LINK_NOT_ALLOWED');
        let parsed: URL;
        try {
          parsed = new URL(input.url);
        } catch {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
          throw new HostError('LINK_NOT_ALLOWED');
        }
        if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openExternalUrl(parsed.href);
        return { opened: true };
      },
      'attachments.reveal': async (input) => {
        if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
        if (typeof input.attachmentId !== 'string') throw new HostError('INVALID_INPUT');
        let owner: ObjectRef | string | undefined;
        if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
          const raw = input.owner as Data;
          if ((raw.kind === 'bot' || raw.kind === 'flow') && typeof raw.id === 'string') {
            owner = { kind: raw.kind, id: raw.id };
          }
        } else if (typeof input.botId === 'string') {
          owner = input.botId;
        }
        if (!owner) throw new HostError('INVALID_INPUT');
        const resolved = domains.attachmentPath?.(owner, input.attachmentId);
        if (!resolved?.path) throw new HostError('ATTACHMENT_UNAVAILABLE');
        platform.showItemInFolder(resolved.path);
        return { revealed: true };
      },
      'artifacts.list': (input) => {
        if (typeof input.runId !== 'string' || !runtime.runs.get(input.runId)) throw new HostError('NOT_FOUND');
        return store.list('artifacts').filter((artifact) => artifact.runId === input.runId);
      },
      'artifacts.read': (input) => {
        if (typeof input.artifactId !== 'string' || typeof input.runId !== 'string' || !runtime.runs.get(input.runId)) {
          throw new HostError('INVALID_INPUT');
        }
        const { artifact, bytes } = artifacts.read(input.artifactId, input.runId);
        const { kind, mimeType, dangerous } = classifyAttachment(artifact.name);
        const meta = {
          id: artifact.id,
          botId: '',
          runId: artifact.runId,
          name: artifact.name,
          mimeType,
          bytes: artifact.bytes,
          kind,
          ...(dangerous ? { dangerous: true } : {}),
          sha256: artifact.sha256,
          createdAt: Date.now(),
        };
        const maxTextPreview = 128_000;
        const maxBinaryPreview = 15 * 1024 * 1024;
        if (kind === 'text') {
          const truncated = bytes.length > maxTextPreview;
          return {
            meta,
            text: bytes.subarray(0, maxTextPreview).toString('utf8'),
            truncated,
          };
        }
        if ((kind === 'image' || kind === 'pdf') && bytes.length <= maxBinaryPreview) {
          return {
            meta,
            base64: bytes.toString('base64'),
            dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
          };
        }
        return { meta };
      },
      'artifacts.saveResult': (input) => {
        if (typeof input.runId !== 'string') throw new HostError('INVALID_INPUT');
        const run = runtime.runs.get(input.runId);
        if (!run || (run.status !== 'succeeded' && run.status !== 'partial') || !run.text)
          throw new HostError('RESULT_UNAVAILABLE');
        const existing = store.list('artifacts').find((item) => item.runId === run.id && item.name === 'result.txt');
        if (existing) return existing;
        return artifacts.publish(run.id, 'result.txt', Buffer.from(run.text));
      },
      'artifacts.export': async (input) => {
        if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
        if (typeof input.artifactId !== 'string' || typeof input.runId !== 'string' || !runtime.runs.get(input.runId)) {
          throw new HostError('INVALID_INPUT');
        }
        const { artifact, bytes } = artifacts.read(input.artifactId, input.runId);
        const safeName = artifact.name.replace(/[/\\\0]/g, '_');
        const filePath = await platform.showSaveDialog({ defaultPath: safeName });
        if (!filePath) return false;
        await writeFile(filePath, bytes, { mode: 0o600 });
        return true;
      },
      'library.revealOrOpen': async (input) => {
        if (typeof input.itemId !== 'string' || !input.itemId.trim()) throw new HostError('INVALID_INPUT');
        const mode = input.mode === 'export' || input.mode === 'openSystem' ? input.mode : 'reveal';
        if (!domains.resolveLibraryItemForLocalAction) throw new HostError('ACTION_UNSUPPORTED');
        const resolved = domains.resolveLibraryItemForLocalAction(input.itemId.trim());
        const rawLeaf = basename(resolved.item.name.replace(/\\/g, '/'))
          .replace(/[\0-\x1f\x7f/\\]/g, '_')
          .trim()
          .slice(0, 180);
        const safeName = !rawLeaf || rawLeaf === '.' || rawLeaf === '..' ? 'document' : rawLeaf;

        const materializeReadableCopy = async (): Promise<string> => {
          const shaPrefix = (resolved.item.sha256 || '').replace(/[^0-9a-f]/gi, '').slice(0, 16) || 'item';
          const copyDir = resolve(root, 'tmp-open', shaPrefix);
          mkdirSync(copyDir, { recursive: true, mode: 0o700 });
          const targetPath = resolve(copyDir, safeName);
          if (!targetPath.startsWith(`${copyDir}/`) && targetPath !== copyDir) {
            throw new HostError('RESOURCE_OUT_OF_SCOPE');
          }
          await writeFile(targetPath, resolved.bytes, { mode: 0o600 });
          return targetPath;
        };

        if (mode === 'export') {
          if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
          const filePath = await platform.showSaveDialog({ defaultPath: safeName });
          if (!filePath) return { ok: false, cancelled: true };
          await writeFile(filePath, resolved.bytes, { mode: 0o600 });
          platform.showItemInFolder?.(filePath);
          return { ok: true, exported: true };
        }

        if (mode === 'openSystem') {
          if (resolved.item.dangerous) throw new HostError('DANGEROUS_FILE_BLOCKED');
          if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
          const targetPath =
            resolved.item.entryKind === 'workspace_doc' && resolved.localPath
              ? resolved.localPath
              : await materializeReadableCopy();
          await platform.openPath(targetPath);
          return { ok: true, opened: true };
        }

        // reveal
        if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
        if (resolved.item.entryKind === 'workspace_doc' && resolved.localPath) {
          platform.showItemInFolder(resolved.localPath);
          return { ok: true, revealed: true };
        }
        // For managed UUID blobs, materialize a readable private copy with its semantic filename before revealing.
        const readablePath = await materializeReadableCopy();
        platform.showItemInFolder(readablePath);
        return { ok: true, revealed: true };
      },
      'remote.getPushPreferences': () => {
        const s = remoteService.devices.getSettings();
        return {
          pushNotificationLevel: s.pushNotificationLevel ?? 'needs_me',
          pushDeliveryMode: s.pushDeliveryMode ?? 'auto',
        };
      },
      'remote.testPush': async (input) => {
        const targetDeviceId =
          typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim() : undefined;
        return remotePush.sendTestPush(targetDeviceId);
      },
    },
    {
      onTrace: (span) => diagnostics.trace.record(span),
    },
  );

  function pause() {
    awake = false;
    awakeEpoch++;
    if (recoveryTimer) clearTimeout(recoveryTimer);
    hostLog.info('Host pausing');
    releaseRunPowerBlocker();
    scheduler.pause();
    runtime.pause();
    void channels.close();
    void localApi.close();
    void remoteService.pause();
  }

  function scheduleRetentionPruner() {
    if (!store.pruneRetention || closed || retentionInitTimer || retentionIntervalTimer) return;
    const runPrune = () => {
      if (closed) return;
      try {
        const res = store.pruneRetention?.();
        if (res && (res.prunedRuns > 0 || res.deletedEvents > 0)) {
          hostLog.info('Pruned expired run_events retention batch', res);
        }
      } catch (error) {
        hostLog.warn('Retention pruner pass failed', { error });
      }
    };
    retentionInitTimer = setTimeout(() => {
      retentionInitTimer = undefined;
      runPrune();
    }, 15_000);
    retentionInitTimer.unref();
    retentionIntervalTimer = setInterval(runPrune, 24 * 60 * 60 * 1000);
    retentionIntervalTimer.unref();
  }

  function resume(cold = false) {
    const epoch = ++awakeEpoch;
    if (closed || awake) return;
    hostLog.info('Host resuming', { cold });
    if (cold) {
      runtime.recover();
      scheduleRetentionPruner();
    }
    recoveryPending = processes.blocksRecovery();
    if (recoveryPending) {
      recoveryTimer = setTimeout(() => resume(), 1500);
      onChange();
      return;
    }
    scheduler.reconcile(true);
    if (epoch !== awakeEpoch || closed) return;
    awake = true;
    scheduler.resume();
    runtime.resume();
    reconcileRunPowerBlocker();
    void channels.startAll();
    void localApi.startIfEnabled();
    void remoteService.resume();
    void domains.startComputerUseIfEnabled?.();
    settings.deliver();
    onChange();
  }

  return {
    invoke,
    store,
    getLanguage: settings.getLanguage,
    setLanguage: settings.setLanguage,
    pause,
    resume,
    onChannelsSystemResume: () => channels.onSystemResume(),
    diagnostics,
    telemetry,
    updates,
    remote: { identity: remoteIdentity, gateway: remoteGateway, service: remoteService, push: remotePush },
    getBehavior: () => settings.getBehavior(),
    getTrayStatus: () => {
      const connected = new Set<string>([
        ...(remoteService.lanServer?.activeDeviceIds() ?? []),
        ...(remoteService.relayClient?.activeDeviceIds() ?? []),
      ]);
      const usageSummary = usage.getTraySummary();
      return {
        activeRunCount: countActiveRuns(),
        scheduleRunning: awake,
        remoteConnectedCount: connected.size,
        todayTokens: usageSummary.todayTokens,
        todayApiCostUsd: usageSummary.todayApiCostUsd,
        ...(usageSummary.lowestQuotaRemainingPercent !== undefined
          ? { lowestQuotaRemainingPercent: usageSummary.lowestQuotaRemainingPercent }
          : {}),
      };
    },
    isAwake: () => awake,
    getRelayProxyMode: () => remoteService.devices.getSettings().relayProxyMode ?? 'auto',
    prepareModels: () => models.prepareConfiguredRuntimes?.(),
    shutdown() {
      return (session ??= (async () => {
        hostLog.info('Host shutting down');
        diagnostics.markShutdownBegin('host-shutdown');
        pause();
        closed = true;
        if (updateTimer) clearTimeout(updateTimer);
        if (retentionInitTimer) clearTimeout(retentionInitTimer);
        if (retentionIntervalTimer) clearInterval(retentionIntervalTimer);
        retentionInitTimer = undefined;
        retentionIntervalTimer = undefined;
        releaseRunPowerBlocker();
        updates.dispose();
        remotePush.close();
        await remoteService.close();
        remoteGateway.close();
        settings.close();
        const shutdown = runtime.shutdown();
        await Promise.allSettled([
          channels.close(),
          localApi.close(),
          domains.close?.(),
          models.close?.(),
          Promise.resolve(dictation.close()),
        ]);
        await shutdown;
        const traceSnap = diagnostics.trace.summarize();
        if (settledRunsCountForTelemetry > 0 || traceSnap.totalSpans > 0) {
          telemetry.recordEvent(
            buildDailyRuntimeHealthEvent(
              traceSnap,
              Math.round(eventLoop.percentile(95) / 1e6),
              Math.round(process.memoryUsage().rss / (1024 * 1024)),
              settledRunsCountForTelemetry,
            ),
          );
        }
        eventLoop.disable();
        processes.close();
        secrets.clearCache();
        await telemetry.close();
        await diagnostics.close();
        store.close();
      })());
    },
  };
}

export type CoreHost = ReturnType<typeof createCoreHost>;
