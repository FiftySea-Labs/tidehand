import { normalizeLocale, resolveLocale } from '@tidehand/i18n';
import { MIN_SUPPORTED_MOBILE_VERSION } from '@tidehand/remote-protocol';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEventLoopDelayMonitor } from './event-loop-monitor';
import { buildHostTrayStatus } from './host/tray-status';
import {
  dispatchLocalRuntimeRunEvent,
  forwardBotChannelRunActivity,
  type LocalRuntimeRunEvent,
} from './host/local-run-event';
import { HostError } from '../../shared/host';
import type { Data, Domains, HostChangeDetail, Item, Models, Runs, Store } from '../../shared/host';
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
import { createSpeech } from '../domains/speech';
import { createUnifiedInbox } from '../domains/inbox';
import { INBOX_WATCHED_SCOPES, type UnifiedInboxDomain } from '../domains/inbox-types';
import { createOnboardingDomain } from '../domains/onboarding';
import { createSideQuestion } from '../domains/side-question';
import { openWorkspace } from '../storage/sqlite';
import { countRunsByStatuses } from '../storage/indexed-queries';
import { createArtifacts } from '../storage/artifacts';
import { createRuntime } from '../runtime/runs';
import { createSecretRedactionRegistry } from '../domains/vault-redaction-registry';
import { createProcessRegistry, type TrackProcess } from '../runtime/process-registry';
import { createChannels } from '../channels';
import { createChannelScheduleDeliveryHooks } from '../channels/channel-helpers';
import { createHostLocalAndMcpServers } from '../mcp-server';
import type { CreateComputerUseOptions, MacPermissionsSnapshot } from '../integrations/computer-use';
import type { RuntimeFetch } from '../models/runtimes/download';
import { fetchRuntimeAssetNode } from '../models/runtimes/node-fetch';
import { createScheduler } from '../schedules';
import { createActions } from '../desktop/actions';
import { createProviderImport } from '../models/provider-import';
import { bindHostModelAvailability, type DispatchConnectionAvailability } from '../models';
import { createUsageService } from '../usage';
import {
  createHostIdentityService,
  createRemoteAclStore,
  createRemoteAuditStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemotePushService,
  createRemoteService,
  DEFAULT_RELAY_HTTP_URL,
  dispatchPrivilegeElevationNotification,
  isDesktopTestBuild,
  isOwnerPolicy,
  type OutboundPushDispatch,
  type PowerBlocker,
} from '../remote';
import type { AppearanceService } from '../appearance';
import type { LoginItemService } from '../desktop/login-item';
import { evaluateRunNotification, isProactiveRun, type FlowNotifyPolicy } from '../desktop/notification-policy';
import type { UpdateBackend } from '../desktop/updater';
import {
  createHostUpdatesBridge,
  isBrowserHumanTakeoverActive,
  type HostUpdateHooksConfig,
} from './host/updates-bridge';
import { createHostCompactionSummarizer } from './host/compaction-summarizer';
import {
  bindRemoteDomainHooks,
  createBriefingDeliveredHandler,
  createHostRetentionPruner,
  createProjectHostDomainCallbacks,
  createScheduleAutoPauseHandler,
  shouldEmitBotSessionsChangedForRunEvent,
  shouldEmitGroupSessionsChangedForRunEvent,
  type RemoteDomainHooks,
} from './host/remote-domain-hooks';
import { createHostSkillLearningSynthesizer } from './host/skill-learning-synthesizer';
import { createHostInboxAdapters } from './host/inbox-adapters';
import { createHostLocalHandlers } from './host/local-handlers';
import { createHostModelAndAuthWrappers } from './host/model-auth-wrappers';
import { createHostPushDeliverer } from './host/push-delivery';
import { createHostSettingsBridge } from './host/settings-bridge';
import { createHostSettingsOverviewBridge } from './host/settings-overview-bridge';
import { createHostSystemPermissionsBridge } from './host/system-permissions-bridge';
import { createCoreSecrets, type SecretBackend } from './secrets';
import { buildOverlayStatusProjection } from './overlay-status';
import { createCoreSettings, type CoreSettingsHooks, type DesktopBehavior, type ShortcutOverrides } from './settings';
import { STORE_TABLES as T } from '../../shared/store-tables';

export type CoreSecrets = ReturnType<typeof createCoreSecrets>;

export type ChannelCapableDomains = Domains & Partial<ReturnType<typeof import('../domains').createDomains>>;

export interface CoreHostPlatformHooks {
  secretBackend: SecretBackend;
  fetchRuntimeAsset?: RuntimeFetch;
  powerBlocker?: PowerBlocker;
  settingsHooks?: Pick<CoreSettingsHooks, 'revealData' | 'openLoginItemsSettings' | 'notify'>;
  openExternalUrl?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<boolean>;
  showItemInFolder?: (targetPath: string) => void;
  trashItem?: (targetPath: string) => Promise<void>;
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
  notifyMacAttention?: () => void;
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
    options?: import('../domains').CreateDomainsOptions,
  ): ChannelCapableDomains;
  models(store: Store, secrets: CoreSecrets, track: TrackProcess): Models;
  modelAvailability?: DispatchConnectionAvailability;
  platform: CoreHostPlatformHooks;
  remoteOptions?: CoreHostRemoteOptions;
  appearance?: AppearanceService;
  loginItem?: LoginItemService;
  isWindowFocused?: () => boolean;
  onBehaviorChange?: (behavior: DesktopBehavior) => void;
  onShortcutsChange?: (shortcuts: ShortcutOverrides) => void;
  onStatusIslandChange?: (enabled: boolean) => void;
  deferWatchers?: boolean;
  onBotDeleted?: (botId: string) => void;
  onLanguageChange?: (language: 'en' | 'zh-CN') => void;
  onLocalRunEvent?: (event: LocalRuntimeRunEvent) => void;
  onProjectFsChanged?: (event: import('../../shared/projects').ProjectFsDeltaEvent) => void;
  updateBackend?: UpdateBackend;
  updateHooks?: HostUpdateHooksConfig;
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
  autoSyncModelCatalog?: boolean;
  autoRefreshAccountQuotas?: boolean;
};

const UNSUPPORTED_PERMISSIONS: MacPermissionsSnapshot = {
  screenRecording: 'unsupported',
  accessibility: 'unsupported',
};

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
  let networkResumed = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryPending = false;
  let unifiedInbox: UnifiedInboxDomain | undefined;

  let pendingNotificationCount = 0;
  let pendingScopes = new Set<string>();
  let pendingUnscoped = false;
  let settings: ReturnType<typeof createCoreSettings>;

  const store = openWorkspace(root, (notify, scopes) => {
    if (notify) pendingNotificationCount += 1;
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
      if (awake && pendingNotificationCount > 0) {
        pendingNotificationCount = 0;
        settings.deliver();
      }
      if (
        detail?.scopes?.some((scope) => scope === 'workspace_files' || scope === 'turn_change_sets' || scope === 'bots')
      ) {
        domains?.invalidateLibraryWorkspaceCache?.();
      }
      if (detail?.scopes?.some((scope) => scope === 'bots' || scope === 'flows')) {
        remoteHooks.botGroupsChanged?.();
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
            .list<Item & { status?: string }>(T.attention_requests)
            .filter((r) => r.status === 'pending').length;
          platform.setBadgeCount(pendingAtt);
        }
      }
      onChange(detail);
    }, 50);
  });

  const eventLoop = createEventLoopDelayMonitor();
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

  const secrets = createCoreSecrets(store, platform.secretBackend);
  const redactionRegistry = createSecretRedactionRegistry(store, secrets);
  void redactionRegistry.hydrate().catch(() => {});
  const runtime = createRuntime(store, Date.now, 4, { replyMask: redactionRegistry });
  const processes = createProcessRegistry(store);
  const remoteAcl = createRemoteAclStore(store);
  const artifacts = createArtifacts(root, store);
  const remoteHooks: RemoteDomainHooks = {};
  const domains = adapters.domains(store, runtime.runs, secrets, processes.track, {
    root,
    browserProfileRoot: root,
    aclStore: remoteAcl,
    artifacts,
    redactionRegistry,
    onBrowserChanged: onChange,
    onBotDeleted: adapters.onBotDeleted,
    onBotGroupsChanged: () => remoteHooks.botGroupsChanged?.(),
    onMemoryChanged: (botId, epoch) => remoteEventBusRef?.emitMemoryChanged(botId, epoch),
    onGroupChatChanged: (id, sid) => remoteHooks.groupChatChanged?.(id, sid),
    onSessionCompacted: (botId, sid) => remoteHooks.sessionCompacted?.(botId, sid),
    onSessionChanged: (botId, sid) => {
      onChange({ scopes: ['bot_sessions', 'messages'] });
      remoteHooks.sessionChanged?.(botId, sid);
    },
    onSkillsHotReload: (skillId) => remoteHooks.skillsHotReload?.(skillId),
    onWorkspaceFilesChanged: () => onChange({ scopes: ['workspace_files'] }),
    ...createProjectHostDomainCallbacks({ remoteHooks, onProjectFsChanged: adapters.onProjectFsChanged, onChange }),
    registerProjectProposalRejectUndo: (proposalId, principalId) =>
      unifiedInbox?.registerProjectProposalRejectUndo?.(proposalId, principalId) ?? '',
    trashItem: platform.trashItem,
    computerOptions: {
      fetchAsset: fetchRuntime,
      probePermissions: platform.probeMacPermissions ?? (() => UNSUPPORTED_PERMISSIONS),
      ...(platform.computerSafety ? { safety: platform.computerSafety } : {}),
      onChange,
    },
  });

  const models = adapters.models(store, secrets, processes.track);
  bindHostModelAvailability(models, store, adapters.modelAvailability);
  domains.bindRuntimePorts?.({
    codexSearchDelegate: (query, signal) => models.searchWebWithCodex?.(query, signal) ?? Promise.resolve(null),
  });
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
    sendMessage: (input) => domains.handlers['conversations.send']!(input) as Data,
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
  const speech = createSpeech(store, secrets, {
    root,
    fetchRuntime,
    cloudFetcher: adapters.telemetry?.fetchImpl,
    onChange,
  });

  const usage = createUsageService(store, {
    root,
    autoSyncCatalog: adapters.autoSyncModelCatalog,
    autoRefreshQuotas: adapters.autoRefreshAccountQuotas ?? adapters.autoSyncModelCatalog,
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

  let remoteEventBusRef: ReturnType<typeof createRemoteEventBus> | undefined;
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
            domains.stageAttachmentBuffer!({ owner: { kind: 'bot', id: botId }, name, bytes, mimeType })
        : undefined,
      removeStagedAttachments: domains.removeStagedAttachments
        ? ({ botId, attachmentIds }) => domains.removeStagedAttachments!({ kind: 'bot', id: botId }, attachmentIds)
        : undefined,
      readAttachmentBytes: domains.readAttachmentBytes
        ? (attachmentId, botId) => domains.readAttachmentBytes!(attachmentId, { kind: 'bot', id: botId })
        : undefined,
      ...createChannelScheduleDeliveryHooks({
        store,
        mirrorChannelScheduledPush: domains.mirrorChannelScheduledPush,
        onChange,
        getRemoteEventBus: () => remoteEventBusRef,
      }),
    },
    undefined,
    {
      mediaCacheRoot: join(root, 'channel-media'),
    },
  );
  domains.bindRuntimePorts?.({ channelBridge: channels.outboundBridge });

  const localApi = createHostLocalAndMcpServers(
    store,
    runtime.runs,
    root,
    domains,
    redactionRegistry.maskText,
    onChange,
  );

  const remoteIdentity = createHostIdentityService(store, secrets);
  const remoteEventBus = createRemoteEventBus({ store, aclStore: remoteAcl });
  remoteEventBusRef = remoteEventBus;
  const remoteAudit = createRemoteAuditStore(store);
  const remoteLog = createLogger('remote');
  let invoke!: ReturnType<typeof createActions>;
  let remoteService!: ReturnType<typeof createRemoteService>;

  const getRemoteHostIdentity = async () => {
    const id = await remoteIdentity.ensure();
    const configuredName = store.get<{ id: string; hostName?: string }>(T.remote_settings, 'remote-mobile')?.hostName;
    return { hostId: id.hostId, hostName: configuredName || id.hostName };
  };

  const deliverSealedPush = createHostPushDeliverer({
    customDeliver: adapters.pushGatewayDeliver,
    getRemoteService: () => remoteService,
    remoteIdentity,
    logger: remoteLog,
  });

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
    onPrivilegeElevated: (event) => dispatchPrivilegeElevationNotification(event, settings, onChange, store),
    onDeviceDisconnected: (deviceId) => domains.releaseWatcherOwner?.(`remote:${deviceId}`),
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
    getOverlayHints: (policy) =>
      isOwnerPolicy(policy) || policy.capabilities.allowOverlayDirect === true
        ? (remoteService?.getActiveOverlayHints() ?? [])
        : [],
    isEnabled: () => store.get<{ id: string; enabled?: boolean }>(T.remote_settings, 'remote-mobile')?.enabled === true,
    invokeHostAction: (action, input) => invoke(action, input),
    stageAttachmentBuffer: domains.stageAttachmentBuffer
      ? (params) => domains.stageAttachmentBuffer!(params)
      : undefined,
    eventBus: remoteEventBus,
  });

  bindRemoteDomainHooks(remoteHooks, {
    bumpSyncRevision: () => remoteGateway.bumpSyncRevision(),
    eventBus: remoteEventBus,
    onSkillsChanged: (skillId) => {
      hostLog.info('Skill hot-reloaded from disk', { skillId });
      onChange({ scopes: ['skills', 'skill_optouts', 'capability_refs', 'skill_learning_suggestions'] });
    },
    onAclChanged: (principalId) => remoteGateway.notifyAclChanged(principalId),
  });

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

  domains.bindRuntimePorts?.({
    webhookRelayBridge: {
      getHostId: async () => (await remoteIdentity.ensure()).hostId,
      getPublicRelayStatus: () => remoteService.getPublicWebhookRelayStatus(),
      onPublicEndpointsChanged: () => {
        void remoteService.syncPublicWebhooks().catch(() => undefined);
      },
      onPublicEndpointDeleted: (endpointId) => {
        void remoteService.deletePublicWebhook(endpointId).catch(() => undefined);
      },
    },
  });

  const updatesBridge = createHostUpdatesBridge({
    store,
    currentVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    isPackaged: adapters.diagnostics?.isPackaged ?? false,
    getActiveRunCount: countUpdateBlockingRuns,
    getActiveFileTransferCount: () => remoteGateway.transfers.activeTransferCount(),
    getActiveRuntimeDownloadCount: () =>
      (models.activeRuntimeDownloadCount?.() ?? 0) +
      (dictation.isDownloading() ? 1 : 0) +
      (speech.isDownloading() ? 1 : 0),
    isBrowserTakeoverActive: () => isBrowserHumanTakeoverActive(domains.handlers['browser.settings']),
    isRemoteInteractiveActive: () =>
      new Set<string>([
        ...(remoteService.lanServer?.activeDeviceIds() ?? []),
        ...(remoteService.relayClient?.activeDeviceIds() ?? []),
      ]).size > 0,
    openExternalUrl: platform.openExternalUrl,
    updateBackend: adapters.updateBackend,
    updateHooks: adapters.updateHooks,
    pauseScheduler: () => scheduler.pause(),
    resumeScheduler: () => {
      if (awake && !closed) scheduler.resume();
    },
    emitHostUpdateState: (state) => remoteEventBus.emitHostUpdateState(state),
    emitHostRestarting: (payload) => remoteEventBus.emitHostRestarting(payload),
    onChange,
  });
  const updates = updatesBridge.updates;

  const consumePendingNotification = (deliver?: () => void) => {
    if (!awake) return;
    if (settings) deliver?.();
    if (pendingNotificationCount > 0) pendingNotificationCount -= 1;
  };
  runtime.onAttention({
    onCreated: (record) => {
      consumePendingNotification(() => settings.deliverAttention(record));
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
      consumePendingNotification();
      channels.onAttentionSettled(record);
      remoteEventBus.emitAttention('attention.settled', record as unknown as Data);
      remotePush.onAttentionSettled(record.id);
    },
  });

  runtime.onUsageChange((runId) => remoteEventBus.emitRunUsage(runId));
  runtime.onEvent((event, run) => {
    forwardBotChannelRunActivity(event, run, channels);
    channels.onRunEvent(event, run);
    remoteEventBus.emitRunEvent(event.runId, event.seq, event.type, event.payload);
    dispatchLocalRuntimeRunEvent(event, run, adapters.onLocalRunEvent);
    if (run.request.trigger === 'group_message') {
      if (run.request.target.groupChatId && shouldEmitGroupSessionsChangedForRunEvent(run, event.type)) {
        remoteEventBus.emitGroupSessionsChanged(run.request.target.groupChatId, run.request.target.groupSessionId);
      }
    } else if (shouldEmitBotSessionsChangedForRunEvent(run, event.type)) {
      remoteEventBus.emitBotSessionsChanged(run.request.executor.id, run.request.target.sessionId);
      if (event.type === 'settled' && run.request.trigger === 'object_call' && run.request.origin?.asyncTask === true) {
        const caller = run.request.origin.caller as { kind?: string; id?: string } | undefined;
        const parentSessionId =
          typeof run.request.origin.parentSessionId === 'string' ? run.request.origin.parentSessionId : undefined;
        if (caller?.kind === 'bot' && typeof caller.id === 'string' && caller.id) {
          remoteEventBus.emitBotSessionsChanged(caller.id, parentSessionId);
        }
      }
    } else if (
      run.request.executor.kind === 'flow' &&
      ['preparing', 'started', 'waiting', 'resumed', 'settled'].includes(event.type)
    ) {
      remoteEventBus.emitFlowsOverview('flow.run.changed', {
        flowId: run.request.executor.id,
        runId: run.id,
        status: run.status,
      });
    }
    remoteEventBus.emitScheduleRunChanged(run, event.type);
    if (event.type === 'preparing' || event.type === 'started' || event.type === 'settled') {
      remoteService.reconcilePowerBlocker();
      reconcileRunPowerBlocker();
    }
  });

  let settledRunsCountForTelemetry = 0;
  runtime.onSettled((run) => {
    consumePendingNotification(() => settings.deliverRun(run));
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
    scheduler.onRunSettled(run);
    const flowRecord =
      run.request.executor.kind === 'flow'
        ? store.get<{ id: string; name?: string; notifyPolicy?: FlowNotifyPolicy }>(T.flows, run.request.executor.id)
        : undefined;
    const botRecord =
      run.request.executor.kind === 'bot'
        ? store.get<{ id: string; name?: string; notificationLevel?: 'all' | 'needs_me' | 'muted' }>(
            T.bots,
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
        ? store.get<{ id: string; name?: string }>(T.group_chats, run.request.target.groupChatId)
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
          noUpdate: run.result?.noUpdate === true && !run.result?.mcpAuthRequired && !run.result?.browserAuthRequired,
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

  const providerImport = createProviderImport(
    async () => {
      if (!platform.showOpenDialog) return undefined;
      const paths = await platform.showOpenDialog({
        kind: 'file',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      return paths?.[0];
    },
    models.handlers['models.saveConnection'],
    models.handlers['models.refreshCatalog'],
  );

  const shutdownAbort = new AbortController();
  const scheduler = createScheduler(store, runtime, domains, Date.now, {
    emitScheduleSelfHealed: remoteEventBus.emitScheduleSelfHealed,
    onScheduleAutoPaused: createScheduleAutoPauseHandler({
      notifyInbox: () => unifiedInbox?.notifyChanged(),
      onChange,
      sendUrgentPush: (p) => remotePush.onRunSettled({ ...p, quietHours: settings?.getQuietHours?.() }),
    }),
    onScheduleRenamed: (scheduleId, nextTitle) => domains.syncScheduleRenamedSessions?.(scheduleId, nextTitle),
    aclStore: remoteAcl,
    dataRoot: root,
  });
  const shutdownSignal = shutdownAbort.signal;
  domains.bindRuntimePorts?.({
    models,
    compactionSummarizer: createHostCompactionSummarizer(models),
    skillLearningSynthesizer: createHostSkillLearningSynthesizer({ store, models, dataRoot: root, shutdownSignal }),
    scheduleChangeHook: (scheduleId, exemptRunId) => scheduler.onExternalChange(scheduleId, exemptRunId),
    scheduleRunNowHook: (id, requestId, options) => scheduler.runNow(id, requestId, options),
  });

  settings = createCoreSettings(root, store, () => awake, navigate, {
    loginItem: adapters.loginItem,
    onBehaviorChange(behavior) {
      reconcileRunPowerBlocker();
      domains.onBackgroundPreCompactionSettingChanged?.(behavior.backgroundPreCompaction === true);
      domains.bindRuntimePorts?.({
        engineeringCapabilities: { ssh: behavior.sshEnabled !== false, android: false },
      });
      adapters.onBehaviorChange?.(behavior);
    },
    onLanguageChange: (language) => adapters.onLanguageChange?.(language),
    onShortcutsChange: (shortcuts) => adapters.onShortcutsChange?.(shortcuts),
    onStatusIslandChange: (enabled) => adapters.onStatusIslandChange?.(enabled),
    ...platform.settingsHooks,
  });
  getLanguageForTelemetry = () => settings.getLanguage();
  domains.bindRuntimePorts?.({
    engineeringCapabilities: { ssh: settings.getBehavior().sshEnabled !== false, android: false },
    getGlobalQuietHours: () => settings.getQuietHours(),
    onBriefingDelivered: createBriefingDeliveredHandler({
      notifyBriefing: (info) => settings.notifyBriefing(info),
      sendBriefingPush: (p) => remotePush.onRunSettled({ ...p, quietHours: settings.getQuietHours() }),
    }),
  });
  if (!adapters.deferWatchers) domains.startWatchers?.();

  const sysPerms = createHostSystemPermissionsBridge({
    platform,
    domains,
    getSettings: () => settings,
    getRemotePush: () => remotePush,
    getRemoteState: () => remoteService?.devices.getSettings(),
    getLoginItemStatus: () => adapters.loginItem?.getState(),
    isWindowFocused: adapters.isWindowFocused,
  });
  domains.bindRuntimePorts?.({
    settingsBridge: createHostSettingsBridge({ appearance: adapters.appearance, settings, models }),
    tccGuard: sysPerms.tccGuard,
  });

  let session: Promise<void> | undefined;
  let awakeEpoch = 0;

  unifiedInbox = createUnifiedInbox({
    store,
    adapters: createHostInboxAdapters({
      store,
      domains,
      remoteAcl,
      getRemoteService: () => remoteService,
      invokeAction: (action, input) => invoke(action, input),
      warn: (message, details) => hostLog.warn(message, details),
    }),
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

  const settingsOverview = createHostSettingsOverviewBridge({
    models,
    channels,
    domains,
    remoteService,
    updates,
    settings,
    scheduler,
    usage,
    getSystemPermissions: () => sysPerms.service.getSnapshot(),
    appVersion: adapters.diagnostics?.appVersion ?? process.env.npm_package_version ?? '0.1.0',
    gitCommit: buildCommit,
  });

  const modelAndAuthWrappers = createHostModelAndAuthWrappers({
    models,
    domains,
    platform,
    recordModelConfigured: () => telemetry.recordOnboardingStep('model_configured'),
  });
  const localHandlers = createHostLocalHandlers({
    root,
    store,
    domains,
    runs: runtime.runs,
    artifacts,
    platform,
    eventLoop,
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
      ...speech.handlers,
      ...channels.handlers,
      ...localApi.handlers,
      ...remoteService.handlers,
      ...updatesBridge.handlers,
      ...models.handlers,
      ...modelAndAuthWrappers,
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
      ...localHandlers,
      ...sysPerms.handlers,
      'remote.getPushPreferences': () => {
        const s = remoteService.devices.getSettings();
        return {
          pushNotificationLevel: s.pushNotificationLevel ?? 'needs_me',
          pushDeliveryMode: s.pushDeliveryMode ?? 'auto',
        };
      },
      'remote.testPush': async (input) =>
        remotePush.sendTestPush(
          typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim() : undefined,
        ),
    },
    {
      onTrace: (span) => diagnostics.trace.record(span),
    },
  );

  function pause() {
    awake = false;
    networkResumed = false;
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

  const retentionPruner = createHostRetentionPruner({
    pruneRetention: store.pruneRetention ? () => store.pruneRetention?.() : undefined,
    runExpiredScheduleCleanup: () => scheduler.runExpiredCleanup(),
    isClosed: () => closed,
    onPruned: (res) => hostLog.info('Pruned expired retention batch', res),
    onError: (error) => hostLog.warn('Retention pruner pass failed', { error }),
  });

  function resumeNetwork() {
    if (closed) return;
    if (networkResumed) {
      channels.onSystemResume();
      remoteService.onNetworkResume();
      return;
    }
    networkResumed = true;
    hostLog.info('Host resuming network services');
    void channels.startAll();
    void localApi.startIfEnabled();
    void remoteService.resume();
  }

  function resumeSchedulerInternal(cold = false, alsoResumeNetwork = false) {
    const epoch = ++awakeEpoch;
    if (closed || awake) return;
    hostLog.info('Host resuming', { cold, alsoResumeNetwork });
    if (cold) {
      runtime.recover();
      scheduler.migrateLegacySchedules?.();
      retentionPruner.start();
      domains.startIdleSessionSweep?.();
    }
    recoveryPending = processes.blocksRecovery();
    if (recoveryPending) {
      recoveryTimer = setTimeout(() => resumeSchedulerInternal(false, alsoResumeNetwork), 1500);
      onChange();
      return;
    }
    scheduler.reconcile(true);
    if (epoch !== awakeEpoch || closed) return;
    awake = true;
    // Prime notification baseline before resuming runs/schedules so immediate settlements are delivered.
    settings.deliver();
    pendingNotificationCount = 0;
    if (!updatesBridge.isSchedulerPausedForUpdate()) scheduler.resume();
    runtime.resume();
    reconcileRunPowerBlocker();
    if (alsoResumeNetwork && !networkResumed) resumeNetwork();
    void domains.startComputerUseIfEnabled?.();
    onChange();
  }

  const resumeScheduler = (cold = false) => resumeSchedulerInternal(cold, false);
  const resume = (cold = false) => resumeSchedulerInternal(cold, true);

  return {
    invoke,
    store,
    getLanguage: settings.getLanguage,
    setLanguage: settings.setLanguage,
    pause,
    resume,
    resumeNetwork,
    resumeScheduler,
    onChannelsSystemResume: () => channels.onSystemResume(),
    onNetworkOnlineResume: () => {
      channels.onSystemResume();
      remoteService.onNetworkResume();
    },
    diagnostics,
    telemetry,
    updates,
    remote: { identity: remoteIdentity, gateway: remoteGateway, service: remoteService, push: remotePush },
    getBehavior: () => settings.getBehavior(),
    getShortcuts: () => settings.get().shortcuts ?? {},
    getOverlayStatus: (settledRunIds?: readonly string[]) =>
      buildOverlayStatusProjection(store, {
        locale: resolveLocale(settings.getLanguage()),
        ...(settledRunIds && settledRunIds.length > 0 ? { settledRunIds } : {}),
      }),
    getTrayStatus: () =>
      buildHostTrayStatus({
        store,
        language: settings.getLanguage(),
        activeRunCount: countActiveRuns(),
        scheduleRunning: awake,
        lanDeviceIds: remoteService.lanServer?.activeDeviceIds() ?? [],
        relayDeviceIds: remoteService.relayClient?.activeDeviceIds() ?? [],
        usageSummary: usage.getTraySummary(),
      }),
    isAwake: () => awake,
    startWatchers: () => domains.startWatchers?.(),
    releaseWatcherOwner: (ownerKey: string) => domains.releaseWatcherOwner?.(ownerKey) ?? 0,
    getRelayProxyMode: () => remoteService.devices.getSettings().relayProxyMode ?? 'auto',
    prepareModels: () => models.prepareConfiguredRuntimes?.(),
    setBrowserDockHostWindow: (win: Electron.BrowserWindow | null) => domains.setBrowserDockHostWindow?.(win),
    closeBrowserDock: () => domains.closeBrowserDock?.(),
    shutdown() {
      return (session ??= (async () => {
        hostLog.info('Host shutting down');
        diagnostics.markShutdownBegin('host-shutdown');
        pause();
        closed = true;
        shutdownAbort.abort(new Error('host_shutdown'));
        if (updateTimer) clearTimeout(updateTimer);
        retentionPruner.stop();
        releaseRunPowerBlocker();
        updatesBridge.dispose();
        remotePush.close();
        await remoteService.close();
        remoteGateway.close();
        settings.close();
        usage.close();
        const shutdown = runtime.shutdown();
        await Promise.allSettled([
          channels.close(),
          localApi.close(),
          domains.close?.(),
          models.close?.(),
          Promise.resolve(dictation.close()),
          Promise.resolve(speech.close()),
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
