import { assertLiveProjectScope } from '../policy/workspace-scope';
import type { createAttention } from '../runtime/attention';
import { STORE_TABLES } from '../../shared/store-tables';
import { isSessionInPrivacyIsolatedProject } from '../policy/project-privacy';
import type { TrackProcess } from '../runtime/process-registry';
import type { PermissionAutoReviewer } from '../policy/auto-review-contract';
import {
  HostError,
  type Data,
  type Domains,
  type Models,
  type ObjectRef,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { createControlledBrowser, defaultBrowserProfileRoot } from '../integrations/browser';
import {
  createComputerUse,
  defaultComputerProfileRoot,
  type CreateComputerUseOptions,
} from '../integrations/computer-use';
import { createAttachments } from './attachments';
import { createAvatars } from './avatars';
import { createApprovalRules } from './approval-rules';
import { createBotGroups } from './bot-groups';
import { createFlowGroups } from './flow-groups';
import { createPluginAndLanHandlers, createPluginManager } from './plugins';
import { createProjectsDomain } from './projects';
import { createControlActions } from './control-actions';
import type { CompactionSummarizer } from './context';
import { createBots, type Bots } from './bots';
import { createSessionsHandlers } from './sessions/overview';
import { createSessionTitleHandlers, createSessionTitleService } from './session-title';
import { createBotTasksDomain } from './bot-collab-tools';
import { createGroupChats } from './group-chats';
import { createLibrary, type LibraryArtifactReader } from './library';
import { createFlows, isScheduledOrWebhookFlowRun, type Flows } from './flows';
import { createFlowRetrospective, type FlowRetrospective } from './flow-retrospective';
import { createFlowBuilderService, prepareFlowBuilderRun } from './flow-builder';
import { executeDagFlowWithStreamBridge } from './flow-dag-stream-bridge';
import { createMemory } from './memory';
import { createMemoryCuration } from './memory-curation';
import { createAutoReviewReceiptAttacher } from './memory-review-receipts';
import { createFollowUps } from './follow-ups';
import { createReviews } from './memory-reviews';
import { createSkills } from './skills';
import { resolveInlineSkillIdsForRun } from './skill-inline-resolver';
import { createSkillLearningSuggestions, type SkillLearningSynthesizer } from './skill-learning-suggestions';
import { createMcp, type CreateMcpOptions, type DomainSecrets } from './mcp';
import { createMcpApps } from './mcp-apps';
import { createCalls } from './object-calls';
import { createTools } from './tools';
import { createControlActionRestorerHooks } from './tools/control-restorers';
import type { SettingsBridge } from './settings-tools';
import type { ChannelBridge } from './channel-outbound-tools';
import {
  listCombinedSshHosts,
  type EngineeringCapabilities,
  type EngineeringCommandRunner,
  type SshConfigDiscoverer,
} from './engineering-tools';
import { createWebSearch, type CodexSearchDelegate } from './web-search';
import { createTurnChanges } from './turn-changes';
import { createGlobalSearch } from './global-search';
import { createSemanticRetrievalSubsystem } from './semantic-indexer';
import { createGitWorktreeHandlers } from './git-worktrees';
import { createRegistryHandlers } from './registry';
import { createSkillRegistryHandlers } from './skill-remote-package';
import { createVault } from './vault';
import type { SecretRedactionRegistry } from './vault-redaction-registry';
import { createInboundWebhooks, type WebhookPublicRelayStatus } from './webhooks';
import { createProactiveDomain, type ProactiveDomain } from './proactive';
import { createWaitsDomain } from './waits';
import { createWatchersDomain } from './watchers';
import type { QuietHoursConfig } from '@tidehand/remote-protocol';
import { createPortability } from './portability';
import { createWorkspaceFiles } from './workspace-files';
import { createComposerMentions } from './composer-mentions';
import { createRemoteAclStore, resolveEffectiveRunPolicy, type RemoteAclStore } from '../remote/acl';
import { resolveOriginPrincipalId } from '../remote/acl/grants';
import { formatNonBlockingAskUserAnswer } from './ask-user-tool';
import type { TccGuardHooks } from './tools/tcc-guard';
import { isExternalGroupChannel, isNonOwnerChannelDm, isNonOwnerRun } from './trusted-policy';
import type { ProjectFsDeltaEvent } from '../../shared/projects';

export interface CreateDomainsOptions {
  root?: string;
  browser?: ReturnType<typeof createControlledBrowser>;
  browserProfileRoot?: string;
  computerOptions?: CreateComputerUseOptions;
  mcpOptions?: CreateMcpOptions;
  aclStore?: RemoteAclStore;
  artifacts?: LibraryArtifactReader;
  channelBridge?: ChannelBridge;
  engineeringCapabilities?: EngineeringCapabilities;
  engineeringCommandRunner?: EngineeringCommandRunner;
  sshConfigDiscover?: SshConfigDiscoverer;
  onBrowserChanged?: () => void;
  onBotDeleted?: (botId: string) => void;
  onBotGroupsChanged?: () => void;
  onGroupChatChanged?: (groupChatId: string, groupSessionId?: string) => void;
  onSessionCompacted?: (botId: string, sessionId: string) => void;
  onSessionChanged?: (botId: string, sessionId: string) => void;
  onSkillsHotReload?: (skillId: string) => void;
  onWorkspaceFilesChanged?: () => void;
  onProjectFsChanged?: (event: ProjectFsDeltaEvent) => void;
  onAclChanged?: (principalId: string) => void;
  onMemoryChanged?: (botId: string, epoch: number) => void;
  registerProjectProposalRejectUndo?: (proposalId: string, principalId: string) => string;
  trashItem?: (targetPath: string) => Promise<void>;
  redactionRegistry?: SecretRedactionRegistry;
  now?: () => number;
}

export interface DomainRuntimePorts {
  scheduleChangeHook?: (scheduleId: string, exemptRunId?: string) => void;
  scheduleRunNowHook?: (
    scheduleId: string,
    requestId: string,
    options?: { expectedVersion?: number; origin?: Data },
  ) => { id?: string; runId?: string };
  codexSearchDelegate?: CodexSearchDelegate;
  settingsBridge?: SettingsBridge;
  channelBridge?: ChannelBridge;
  engineeringCapabilities?: EngineeringCapabilities;
  models?: Models;
  compactionSummarizer?: CompactionSummarizer | undefined;
  skillLearningSynthesizer?: SkillLearningSynthesizer | undefined;
  permissionAutoReviewer?: PermissionAutoReviewer | undefined;
  getGlobalQuietHours?: () => QuietHoursConfig;
  onBriefingDelivered?: (params: {
    botId: string;
    botName: string;
    sessionId: string;
    count: number;
    title: string;
    summary: string;
    botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  }) => void;
  webhookRelayBridge?: {
    getHostId: () => Promise<string | undefined>;
    getPublicRelayStatus: () => WebhookPublicRelayStatus;
    onPublicEndpointsChanged: () => void;
    onPublicEndpointDeleted: (endpointId: string) => void;
  };
  tccGuard?: TccGuardHooks;
}

export function createDomains(
  store: Store,
  runs: Runs,
  secrets?: DomainSecrets,
  track?: TrackProcess,
  optionsOrRoot?: CreateDomainsOptions | string,
): Domains & {
  close(): Promise<void>;
  releaseWatcherOwner?(ownerKey: string): number;
  validatePrepared(run: Run, prepared: PreparedRun, context?: { toolName?: string; input?: Data }): void;
  bindRuntimePorts(ports: DomainRuntimePorts): void;
  startWatchers?(): void;
  listPublicWebhookEndpoints?(): import('@tidehand/remote-protocol').WebhookEndpointSyncEntry[];
  dispatchWebhook?(input: Data): Promise<Data> | Data;
  wakeWait?(input: Data): Data;
  searchProjectForMcp?(params: {
    projectId: string;
    query: string;
    kinds?: string[];
    limit: number;
    excludedSubdirs?: string[];
  }): Array<{ relPath: string; title?: string; snippet?: string; kind?: string }>;
  submitChannelMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  mirrorChannelScheduledPush?(params: {
    botId: string;
    channelId: string;
    sessionKey: string;
    sessionTitle: string;
    text: string;
    runId: string;
    trigger: import('@tidehand/remote-protocol').MessageTriggerMeta;
  }): string | undefined;
  startFlowWithOrigin(input: Data, origin: Data): { runId: string };
  attachmentPath(ownerOrBotId: ObjectRef | string, attachmentId: string): { path?: string; dangerous?: boolean };
  stageAttachmentBuffer(params: {
    owner: ObjectRef;
    name: string;
    mimeType?: string;
    bytes: Buffer;
  }): import('../../shared/host').AttachmentMeta;
  removeStagedAttachments(owner: ObjectRef, attachmentIds: readonly string[]): void;
  readAttachmentBytes(
    attachmentId: string,
    owner?: ObjectRef,
  ): { name: string; mimeType: string; bytes: Buffer; owner: ObjectRef };
  startComputerUseIfEnabled(): Promise<void>;
  startIdleSessionSweep?(): void;
  onBackgroundPreCompactionSettingChanged?(enabled: boolean): void;
  onAiAutoReviewSettingChanged?(enabled: boolean): void;
  setBrowserDockHostWindow?(win: Electron.BrowserWindow | null): void;
  closeBrowserDock?(): void;
  resolveWorkspacePath?: ReturnType<typeof createWorkspaceFiles>['resolveApprovedPath'];
  resolveProjectFilePath?: ReturnType<typeof createProjectsDomain>['resolveFilePath'];
  controlActions: ReturnType<typeof createControlActions>;
} {
  const options: CreateDomainsOptions =
    typeof optionsOrRoot === 'string' ? { root: optionsOrRoot } : (optionsOrRoot ?? {});
  const root = options.root ?? options.browserProfileRoot;
  const pluginManager = root ? createPluginManager({ store, dataRoot: root, now: options.now }) : undefined;
  pluginManager?.hydrateInstalled();
  const aclStore = options.aclStore ?? createRemoteAclStore(store);
  const bridges: {
    getGlobalQuietHours?: () => QuietHoursConfig;
    onBriefingDelivered?: (params: {
      botId: string;
      botName: string;
      sessionId: string;
      count: number;
      title: string;
      summary: string;
      botNotificationLevel?: 'all' | 'needs_me' | 'muted';
    }) => void;
    webhookRelay?: {
      getHostId: () => Promise<string | undefined>;
      getPublicRelayStatus: () => WebhookPublicRelayStatus;
      onPublicEndpointsChanged: () => void;
      onPublicEndpointDeleted: (endpointId: string) => void;
    };
    scheduleChange?: (scheduleId: string, exemptRunId?: string) => void;
    scheduleRunNow?: (
      scheduleId: string,
      requestId: string,
      options?: { expectedVersion?: number; origin?: Data },
    ) => { id?: string; runId?: string };
    codexSearchDelegate?: CodexSearchDelegate;
    settings?: SettingsBridge;
    channel?: ChannelBridge;
    models?: Models;
    compactionSummarizer?: CompactionSummarizer;
    skillLearningSynthesizer?: SkillLearningSynthesizer;
    permissionAutoReviewer?: PermissionAutoReviewer;
    engineeringCapabilities: EngineeringCapabilities;
    tccGuard?: TccGuardHooks;
  } = {
    channel: options.channelBridge,
    engineeringCapabilities: {
      ssh: options.engineeringCapabilities?.ssh === true,
      android: options.engineeringCapabilities?.android === true,
    },
  };
  let bots: Bots;
  let flows: Flows;
  let proactive!: ProactiveDomain;
  let watchersRef: ReturnType<typeof createWatchersDomain> | undefined;
  let webhooksRef: ReturnType<typeof createInboundWebhooks> | undefined;
  let groupChatsRef: ReturnType<typeof createGroupChats> | undefined;
  let projectsRef: ReturnType<typeof createProjectsDomain> | undefined;
  let flowRetrospectiveRef: FlowRetrospective | undefined;
  let skillLearningSuggestionsRef: ReturnType<typeof createSkillLearningSuggestions> | undefined;
  let toolsRef: ReturnType<typeof createTools> | undefined;
  let libraryRef: ReturnType<typeof createLibrary> | undefined;
  const getCapabilityProbes = () => ({
    browser,
    computer,
    getEngineeringCapabilities: () => bridges.engineeringCapabilities,
    dataRoot: root,
  });
  const semantic = createSemanticRetrievalSubsystem(store, secrets, {
    now: options.now,
    redactionRegistry: options.redactionRegistry,
    dataRoot: root,
  });
  const memory = createMemory(store, () => bots, {
    now: options.now,
    semanticIndexer: semantic.indexer,
    onMemoryChanged: options.onMemoryChanged,
  });
  let controlActionsRef: ReturnType<typeof createControlActions> | undefined;
  const autoReviewReceipts = createAutoReviewReceiptAttacher({
    store,
    getControlActions: () => controlActionsRef,
    memories: memory,
  });
  const attachments = createAttachments(store, root, (owner) => {
    if (owner.kind === 'bot') bots.active(owner.id);
    else flows.active(owner.id);
  });
  const avatars = createAvatars(root);
  const turnChanges = createTurnChanges(
    store,
    root,
    (botId, sessionId) => {
      if (store.get(STORE_TABLES.group_sessions, sessionId)) return;
      bots.getSession(botId, sessionId);
    },
    (flowId) => {
      flows.get(flowId);
    },
  );
  const sessionTitle = createSessionTitleService({
    store,
    getModels: () => bridges.models,
    onSessionChanged: options.onSessionChanged,
    onGroupChanged: options.onGroupChatChanged,
    getUiLocale: () => store.get<{ id: string; language?: string }>(STORE_TABLES.settings, 'desktop')?.language,
    now: options.now,
  });
  bots = createBots(
    store,
    runs,
    memory.snapshot,
    (botId, sourceIds) => {
      memory.invalidate(botId, sourceIds);
      followUps.invalidate(botId, sourceIds);
    },
    attachments,
    {
      previewMemoryRemoval: memory.previewSourceRemoval,
      turnChanges,
      dataRoot: root,
      aclStore,
      onScheduleChanged: (scheduleId) => bridges.scheduleChange?.(scheduleId),
      getCompactionSummarizer: () => bridges.compactionSummarizer,
      getUserProfile: () => memory.getUserProfile(),
      onTurnSettled: (botId, sessionId, meta) => {
        autoReviewReceipts.flushSession(botId, sessionId);
        void sessionTitle.scheduleBotTitleRefinement(botId, sessionId);
        const settledSession = store.get<{ id: string; projectId?: string }>(STORE_TABLES.bot_sessions, sessionId);
        if (!isSessionInPrivacyIsolatedProject(store, settledSession)) {
          reviews.maybeTriggerEventReview(botId, 'turn_milestone');
          reviews.scheduleIdleFlush(botId);
          if (meta?.isOwnerPrivateInteractive) {
            proactive?.onInteractiveTurnSettled(botId, sessionId);
          }
        }
      },
      onPreCompaction: (botId) => {
        reviews.maybeTriggerEventReview(botId, 'pre_compaction');
      },
      onSessionCompacted: options.onSessionCompacted,
      onSessionChanged: options.onSessionChanged,
      onSessionBoundary: (botId) => {
        reviews.maybeTriggerEventReview(botId, 'session_boundary');
      },
      onProactiveSettle: (run, settleOptions) => proactive?.settleRun(run, settleOptions) ?? {},
      onBotDeleted: (botId) => {
        autoReviewReceipts.clearBot(botId);
        reviews.cancelIdleFlush(botId);
        watchersRef?.stopForBot(botId);
        void webhooksRef?.deleteForBot(botId);
        groupChatsRef?.onBotDeleted(botId);
        projectsRef?.cleanupDeletedEntity('bot', botId);
        toolsRef?.disposeTerminalsForBot(botId);
        libraryRef?.invalidateWorkspaceCache(botId);
        options.onBotDeleted?.(botId);
      },
      onSessionDeleted: (sessionId) => {
        toolsRef?.disposeTerminalsForSession(sessionId);
      },
      getCapabilityProbes,
      getProjectRecentExternalEditsSince: (projectId, sinceMs) =>
        projectsRef?.getRecentExternalEditsSince(projectId, sinceMs) ?? [],
      getSessionTitleService: () => sessionTitle,
      semanticIndexer: semantic.indexer,
      maskText: options.redactionRegistry?.maskText,
      ...(options.now ? { now: options.now } : {}),
    },
  );
  const botGroups = createBotGroups(store, { onChanged: options.onBotGroupsChanged });
  const flowGroups = createFlowGroups(store, { onChanged: options.onBotGroupsChanged });
  const projects = createProjectsDomain(store, {
    createDedicatedBot: (spec) => bots.handlers['bots.save'](spec).id,
    dataRoot: root,
    aclStore,
    turnChanges,
    trashItem: options.trashItem,
    onChanged: options.onBotGroupsChanged,
    onScheduleChanged: (scheduleId) => bridges.scheduleChange?.(scheduleId),
    onWatcherChanged: (watcherId) => watchersRef?.syncWatcher(watcherId),
    onProjectFsChanged: options.onProjectFsChanged,
    onAclChanged: options.onAclChanged,
    registerProjectProposalRejectUndo: options.registerProjectProposalRejectUndo,
    semanticIndexer: semantic.indexer,
    getModels: () => bridges.models,
    getSecrets: () => secrets as import('../models/types').Secrets | undefined,
    isTitleNaming: (sessionId) => sessionTitle.isNaming(sessionId),
    ...(options.now ? { now: options.now } : {}),
  });
  projectsRef = projects;
  const groupChats = createGroupChats(store, runs, memory.snapshot, attachments, {
    aclStore,
    onGroupChanged: options.onGroupChatChanged,
    getCapabilityProbes,
    getCompactionSummarizer: () => bridges.compactionSummarizer,
    getSessionTitleService: () => sessionTitle,
  });
  groupChatsRef = groupChats;
  flows = createFlows(
    store,
    runs,
    (input) => bots.submit(input),
    attachments,
    turnChanges,
    root,
    (input) => groupChats.handlers['groupChats.send'](input) as Data,
    {
      aclStore,
      createGroupSession: (input) => groupChats.handlers['groupChats.sessions.create'](input) as { id: string },
      onVersionChanged: (flowId, newVersion, opts) => {
        flowRetrospectiveRef?.onFlowVersionChanged(flowId, newVersion, opts);
      },
      onScheduleChanged: (scheduleId) => bridges.scheduleChange?.(scheduleId),
      getCapabilityProbes,
      hasChannelBridge: () => Boolean(bridges.channel),
    },
  );
  const followUps = createFollowUps(store, runs, bots);
  const curation = createMemoryCuration(store, runs, bots, memory, {
    ...(options.now ? { now: options.now } : {}),
  });
  memory.setLatestUndoableBatchReader((botId) => curation.latestUndoableBatch(botId));
  memory.setReaddGuardHooks(curation.toMemoryReaddGuardHooks());
  const reviews = createReviews(store, runs, bots, memory, {
    isReaddBlocked: (botId, candidateText, sourceRefs) =>
      Boolean(curation.matchesReaddGuard(botId, candidateText, Date.now(), undefined, sourceRefs)),
    recordAutoSettleBatch: (params) => curation.recordReviewAutoSettleBatch(params),
    onAutoSettledMemories: (info) => autoReviewReceipts.onAutoSettled(info),
    onReviewSucceeded: (info) => {
      skillLearningSuggestionsRef?.onMemoryReviewSettled(info);
    },
    ...(options.now ? { now: options.now } : {}),
  });
  proactive = createProactiveDomain(store, runs, bots, {
    getGlobalQuietHours: () =>
      bridges.getGlobalQuietHours?.() ?? { enabled: false, start: '22:30', end: '08:00', allowUrgent: true },
    onBriefingDelivered: (params) => bridges.onBriefingDelivered?.(params),
    onWatcherToggled: (watcherId, enabled) => {
      watchersRef?.handlers['watchers.setEnabled']({ id: watcherId, enabled });
    },
    onScheduleChanged: (scheduleId) => bridges.scheduleChange?.(scheduleId),
    onSessionChanged: options.onSessionChanged,
    ...(options.now ? { now: options.now } : {}),
  });
  const waits = createWaitsDomain(store, runs, bots, options.now);
  const watchers = createWatchersDomain(store, runs, bots, {
    proactive,
    startFlow: (input, origin) => flows.start(input, origin),
    ...(options.now ? { now: options.now } : {}),
  });
  watchersRef = watchers;
  const webhooks = createInboundWebhooks(store, secrets, {
    dataRoot: root,
    ...(options.now ? { now: options.now } : {}),
    getHostId: () => bridges.webhookRelay?.getHostId() ?? Promise.resolve(undefined),
    getPublicRelayStatus: () =>
      bridges.webhookRelay?.getPublicRelayStatus() ?? {
        relayConnected: false,
        relayMode: 'disabled',
        relaySupportsWebhooks: false,
      },
    onPublicEndpointsChanged: () => bridges.webhookRelay?.onPublicEndpointsChanged(),
    onPublicEndpointDeleted: (endpointId) => bridges.webhookRelay?.onPublicEndpointDeleted(endpointId),
    onWakeWait: ({ waitId, summary, payload, sourceLabel, expectedBotId, expectedSourceKind, expectedSourceId }) =>
      waits.wakeWait({ waitId, summary, payload, sourceLabel, expectedBotId, expectedSourceKind, expectedSourceId }),
    onWebhookTriggered: ({
      webhook,
      rawBody,
      parsedJson,
      requestId,
      payloadFilePath,
      batchCount,
      omittedCount,
      eventType,
    }) => {
      const neutralizeFence = (val: string) =>
        val.replace(/<\/untrusted_external_event>/gi, '</untrusted_external_event_escaped>');
      const extraText =
        typeof parsedJson?.text === 'string' && parsedJson.text.trim() && !batchCount
          ? neutralizeFence(parsedJson.text.trim().slice(0, 2000))
          : undefined;
      const eventEnvelope = [
        `[Webhook · ${webhook.name}${eventType ? ` · ${eventType}` : ''}${batchCount && batchCount > 1 ? ` · ${batchCount} events` : ''}]`,
        ...(payloadFilePath ? [`Full payload saved to: ${payloadFilePath}`] : []),
        ...(omittedCount && omittedCount > 0 ? [`(${omittedCount} additional events omitted from preview)`] : []),
        '<untrusted_external_event>',
        ...(extraText ? [`Message: ${extraText}`, ''] : []),
        neutralizeFence(rawBody.slice(0, 4000)),
        '</untrusted_external_event>',
      ].join('\n');
      if (webhook.target.kind === 'bot') {
        const res = bots.submitChannelMessage({
          botId: webhook.target.id,
          sessionKey: `webhook:${webhook.id}`,
          sessionTitle: `Webhook · ${webhook.name}`,
          ...(webhook.sessionId ? { sessionId: webhook.sessionId } : {}),
          ...(webhook.silentByDefault === true ? { silentByDefault: true } : {}),
          requestId,
          text: eventEnvelope,
          origin: {
            kind: 'webhook',
            webhookId: webhook.id,
            sourceKey: `webhook:${webhook.id}`,
            unattended: true,
            sourceLabel: webhook.name,
          },
        });
        return { runId: res.runId };
      }
      const res = flows.start({
        flowId: webhook.target.id,
        requestId,
        input: parsedJson ?? { payload: rawBody, ...(payloadFilePath ? { payloadFilePath } : {}) },
        origin: { kind: 'webhook', webhookId: webhook.id, unattended: true, sourceLabel: webhook.name },
      }) as { id?: string; runId?: string };
      return { runId: res.runId ?? res.id };
    },
  });
  webhooksRef = webhooks;
  const skills = createSkills(store, flows, {
    dataRoot: root,
    aclStore,
    trashItem: options?.trashItem,
    onHotReload: (skillId) => {
      options?.onSkillsHotReload?.(skillId);
    },
  });
  const mcp = createMcp(store, secrets, track, {
    ...options?.mcpOptions,
    ...(options?.redactionRegistry ? { redactionRegistry: options.redactionRegistry } : {}),
  });
  const browser =
    options?.browser ??
    createControlledBrowser(store, options?.browserProfileRoot ?? defaultBrowserProfileRoot(), track, {
      onChange: options?.onBrowserChanged,
    });
  const computer = createComputerUse(store, options?.browserProfileRoot ?? defaultComputerProfileRoot(), {
    track,
    ...options?.computerOptions,
  });
  const calls = createCalls(store, runs, bots, flows, aclStore, attachments);
  const webSearch = createWebSearch(store, secrets, {
    codexSearchDelegate: (query, signal) =>
      bridges.codexSearchDelegate ? bridges.codexSearchDelegate(query, signal) : Promise.resolve(null),
  });
  const approvalRules = createApprovalRules(store);
  const controlActions = createControlActions(
    store,
    createControlActionRestorerHooks({
      store,
      dataRoot: root,
      memory,
      bots,
      botGroups,
      flows,
      skills,
      mcp,
      getSettingsBridge: () => bridges.settings,
      bindMcpServer: (bindInput) => tools.handlers['tools.bindServer'](bindInput) as Data,
      unbindMcpServer: (unbindInput) => tools.handlers['tools.unbindServer'](unbindInput) as Data,
      onScheduleChanged: (scheduleId, exemptRunId) => bridges.scheduleChange?.(scheduleId, exemptRunId),
    }),
  );
  controlActionsRef = controlActions;
  const vault = createVault(store, secrets, options?.redactionRegistry);
  const tools = createTools(store, runs, mcp, calls, reviews, browser, computer, {
    memory,
    bots: () => bots,
    avatars,
    botGroups,
    groupChats,
    flows: () => flows,
    turnChanges,
    webSearch,
    aclStore,
    dataRoot: root,
    approvalRules,
    controlActions,
    markProjectInternalWrite: (projectId, relPath) => projects.markInternalWrite(projectId, relPath),
    projectIndexer: projects.indexer,
    skills,
    vault,
    secrets,
    attachments,
    getChannelBridge: () => bridges.channel,
    getEngineeringCapabilities: () => bridges.engineeringCapabilities,
    getPermissionAutoReviewer: () => bridges.permissionAutoReviewer,
    engineeringCommandRunner: options.engineeringCommandRunner,
    sshConfigDiscover: options.sshConfigDiscover,
    onSessionBoundary: (botId) => {
      reviews.maybeTriggerEventReview(botId, 'session_boundary');
    },
    stageRunAttachment: (run, params) =>
      attachments.stageBytes(run.request.executor, params.name, params.bytes, params.mimeType, {
        sessionId: run.request.target.sessionId,
        groupChatId: run.request.target.groupChatId,
        runId: run.id,
        ...(params.caption ? { caption: params.caption } : {}),
        ...(params.origin ? { origin: params.origin } : {}),
      }),
    getSettingsBridge: () => ({
      ...(bridges.settings ?? {}),
      getBrowserSettings: () => browser.settingsView(),
      getComputerUseSettings: () => computer.handlers['computer.settings']({}) as Data,
    }),
    scheduleHooks: {
      onScheduleChanged: (scheduleId, exemptRunId) => bridges.scheduleChange?.(scheduleId, exemptRunId),
      onRunNow: (scheduleId, requestId, options) => {
        if (!bridges.scheduleRunNow) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: 'schedule_run_now' });
        return bridges.scheduleRunNow(scheduleId, requestId, options);
      },
    },
    proactive,
    waits,
    watchers,
    webhooks,
    getTccGuard: () => bridges.tccGuard,
    ...(options.redactionRegistry ? { redactSecret: (text: string) => options.redactionRegistry!.maskText(text) } : {}),
    nonBlockingAskUser: (() => {
      const ctrl = (
        runs as Runs & {
          attentionControls?: ReturnType<typeof createAttention>;
        }
      ).attentionControls;
      return ctrl
        ? {
            create: ({ run, summary, details }: { run: Run; summary: string; details: Data }) =>
              ctrl.createNonBlockingInput(run, summary, details),
            withdraw: (
              attentionId: string,
              scope: { botId: string; sessionId?: string; principalId?: string },
              reason?: string,
            ) => ctrl.withdrawNonBlockingInput(attentionId, scope, reason),
          }
        : undefined;
    })(),
  });
  const runtimeRuns = runs as Runs & {
    attentionControls?: ReturnType<typeof createAttention>;
    steerActive?: (input: Data) => Promise<unknown> | unknown;
  };
  toolsRef = tools;
  runtimeRuns.attentionControls?.setOnNonBlockingInputAnswered(
    async ({ record, run, answer, origin, callerOrigin }) => {
      const origRun = runs.get(record.runId) ?? run;
      const detailOrigin =
        record.details?.origin && typeof record.details.origin === 'object' && !Array.isArray(record.details.origin)
          ? (record.details.origin as Data)
          : undefined;
      const effectiveOrigin = origRun?.request.origin ?? origin ?? detailOrigin;
      // Fail closed if originating run is missing and the card wasn't explicitly an owner card.
      if (!origRun && (!effectiveOrigin || record.details?.requesterOnly === true)) return;
      const callerPrincipal = callerOrigin ? resolveOriginPrincipalId(callerOrigin) : undefined;
      const effectivePrincipal = effectiveOrigin ? resolveOriginPrincipalId(effectiveOrigin) : 'owner';
      if (callerPrincipal && callerPrincipal !== 'owner' && effectivePrincipal === 'owner') return;
      const botId =
        origRun?.request.executor.kind === 'bot'
          ? origRun.request.executor.id
          : typeof record.details?.rootBotId === 'string'
            ? record.details.rootBotId
            : undefined;
      const sessionId =
        origRun?.request.target.sessionId ??
        (typeof record.details?.rootSessionId === 'string' ? record.details.rootSessionId : undefined);
      if (!botId || !sessionId) return;
      const formatted = formatNonBlockingAskUserAnswer(record.details, answer);
      const submitPayload: Data = {
        botId,
        sessionId,
        text: formatted,
        requestId: `nb-ask:${record.id}`,
        ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
      };
      try {
        const steered = runtimeRuns.steerActive?.(submitPayload);
        if (steered !== undefined) {
          await steered;
          return;
        }
        bots.submit(submitPayload);
      } catch {
        // Best-effort follow-up delivery for non-blocking ask_user responses; fall back to bots.submit if steer unavailable.
        try {
          bots.submit(submitPayload);
        } catch {
          // Best-effort fallback submit for non-blocking ask_user responses.
        }
      }
    },
  );
  const workspaceFiles = createWorkspaceFiles(store, (botId) => bots.active(botId), {
    dataRoot: root,
    aclStore,
    trashItem: options.trashItem,
    notifyWorkspaceChanged: options.onWorkspaceFilesChanged,
  });
  const composerMentions = createComposerMentions(store, {
    workspaceFiles,
    skills,
    aclStore,
  });
  const library = createLibrary({
    store,
    attachments,
    artifacts: options.artifacts,
    dataRoot: root,
    aclStore,
  });
  libraryRef = library;
  const botTasks = createBotTasksDomain(store, runs, bots, attachments);
  const globalSearch = createGlobalSearch(store, aclStore);
  const portability = createPortability(store, bots, flows);
  const mcpApps = createMcpApps(store, mcp);
  const worktreeHandlers = createGitWorktreeHandlers();
  const registryHandlers = createRegistryHandlers();
  const flowRetrospective = createFlowRetrospective({
    store,
    runs,
    flows: () => flows,
    dataRoot: root,
    listMcpTools: () => mcp.listTools(),
    submitToBot: (input) => bots.submit(input),
    ...(options.now ? { now: options.now } : {}),
  });
  flowRetrospectiveRef = flowRetrospective;
  const flowBuilder = createFlowBuilderService({
    store,
    aclStore,
    onFlowUpdated: () => {
      store.emitScopeChange?.('flows', true);
    },
    ...(options.now ? { now: options.now } : {}),
    runBuilderTurn: async ({ flow, text: userText, selectedStepId, promptContext, signal }) => {
      if (signal.aborted) throw new HostError('RUN_CANCELLED');
      const started = runs.start({
        requestId: `flow-builder:${flow.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        trigger: 'flow_builder',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        origin: { kind: 'flow_builder', ...(selectedStepId ? { selectedStepId } : {}) },
        input: { text: userText, promptContext },
      });
      const onAbort = () => {
        try {
          runs.cancel(started.id);
        } catch {
          // Ignore cancel race.
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const settled = await runs.wait(started.id, signal);
        return {
          text: settled.text ?? '',
          runId: settled.id,
          ...(settled.status !== 'succeeded' ? { error: settled.error ?? 'RUN_FAILED' } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  });
  const skillRegistryHandlers = createSkillRegistryHandlers({ store, dataRoot: root });
  const skillLearningSuggestions = createSkillLearningSuggestions(store, {
    skills,
    dataRoot: root,
    recordControlAction: (entry) => controlActions.record(entry),
    synthesizeDraft: (params) => (bridges.skillLearningSynthesizer ? bridges.skillLearningSynthesizer(params) : null),
    ...(options.redactionRegistry ? { redactSecret: (text) => options.redactionRegistry!.maskText(text) } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  skillLearningSuggestionsRef = skillLearningSuggestions;
  const resolveRunContextMentions = async (
    run: Run,
    rawText: string,
    contextRefs?: readonly import('@tidehand/composer-kit').StructuredContextRef[],
  ): Promise<string | undefined> => {
    if (
      run.request.executor.kind !== 'bot' ||
      (run.request.trigger !== 'bot_message' && run.request.trigger !== 'group_message')
    ) {
      return undefined;
    }
    if (!rawText.trim() && (!contextRefs || contextRefs.length === 0)) {
      return undefined;
    }
    const alreadyBoundSkillIds = resolveInlineSkillIdsForRun(store, run, aclStore);
    const principalId =
      typeof run.request.origin?.principalId === 'string' ? run.request.origin.principalId : undefined;
    const principalPolicy = resolveEffectiveRunPolicy(aclStore, run);
    const nonOwnerRun = isNonOwnerRun(run, principalPolicy);
    const nonOwnerChannelDm = isNonOwnerChannelDm(run);
    const sessionProjectId = (() => {
      if (run.request.trigger === 'group_message') {
        const gSid = run.request.target.groupSessionId ?? run.request.target.sessionId;
        if (!gSid) return undefined;
        const gs = store.get<{ id: string; projectId?: string }>(STORE_TABLES.group_sessions, gSid);
        return typeof gs?.projectId === 'string' && gs.projectId.trim() ? gs.projectId.trim() : undefined;
      }
      const sid = run.request.target.sessionId;
      if (!sid) return undefined;
      const bs = store.get<{ id: string; projectId?: string }>(STORE_TABLES.bot_sessions, sid);
      return typeof bs?.projectId === 'string' && bs.projectId.trim() ? bs.projectId.trim() : undefined;
    })();
    const block = await composerMentions.resolveContextMentions({
      botId: run.request.executor.id,
      groupChatId: run.request.target.groupChatId,
      ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
      isGroupChat: run.request.trigger === 'group_message',
      rawText,
      contextRefs,
      principalId,
      nonOwnerRun,
      nonOwnerChannelDm,
      isExternalGroupChannel: isExternalGroupChannel(run),
      alreadyBoundSkillIds,
    });
    return block || undefined;
  };
  return {
    handlers: {
      ...bots.handlers,
      ...proactive.handlers,
      ...waits.handlers,
      ...watchers.handlers,
      ...botTasks.handlers,
      ...botGroups.handlers,
      ...flowGroups.handlers,
      ...projects.handlers,
      ...groupChats.handlers,
      ...attachments.handlers,
      ...avatars.handlers,
      ...workspaceFiles.handlers,
      ...composerMentions.handlers,
      ...library.handlers,
      ...globalSearch.handlers,
      ...semantic.handlers,
      ...portability.handlers,
      ...mcpApps.handlers,
      ...worktreeHandlers,
      ...registryHandlers,
      ...skillRegistryHandlers,
      ...vault.handlers,
      ...webhooks.handlers,
      ...turnChanges.handlers,
      ...approvalRules.handlers,
      ...controlActions.handlers,
      ...flows.handlers,
      ...flowRetrospective.handlers,
      ...flowBuilder.handlers,
      ...memory.handlers,
      ...curation.handlers,
      ...followUps.handlers,
      ...reviews.handlers,
      ...skills.handlers,
      ...skillLearningSuggestions.handlers,
      ...mcp.handlers,
      ...browser.handlers,
      ...computer.handlers,
      ...webSearch.handlers,
      ...calls.handlers,
      ...tools.handlers,
      ...createSessionTitleHandlers({ store, runs, sessionTitle, submitBotMessage: (input) => bots.submit(input) }),
      ...createSessionsHandlers({ store, aclStore, getSessionTitleService: () => sessionTitle, now: options.now }),
      'ssh.listHosts': async () => {
        const summary = await listCombinedSshHosts(store, options.sshConfigDiscover);
        return {
          enabled: bridges.engineeringCapabilities.ssh === true,
          ...summary,
        };
      },
      ...createPluginAndLanHandlers({
        store,
        dataRoot: root,
        pluginManager,
        projects,
        aclStore,
        saveMcpServer: (payload) => Promise.resolve(mcp.handlers['tools.save']!(payload) as Data),
        deleteMcpServer: (payload) => Promise.resolve(mcp.handlers['tools.delete']!(payload) as Data),
        setTrustReadOnlyHint: (payload) =>
          Promise.resolve(mcp.handlers['tools.setTrustReadOnlyHint']!(payload) as Data),
        testMcpConnection: (payload) => Promise.resolve(mcp.handlers['tools.testConnection']!(payload) as Data),
      }),
    },
    bindRuntimePorts(ports) {
      if (ports.scheduleChangeHook) bridges.scheduleChange = ports.scheduleChangeHook;
      if (ports.scheduleRunNowHook) bridges.scheduleRunNow = ports.scheduleRunNowHook;
      if (ports.codexSearchDelegate) bridges.codexSearchDelegate = ports.codexSearchDelegate;
      if (ports.settingsBridge) bridges.settings = ports.settingsBridge;
      if (ports.channelBridge) bridges.channel = ports.channelBridge;
      if (ports.engineeringCapabilities) {
        bridges.engineeringCapabilities = {
          ssh: ports.engineeringCapabilities.ssh === true,
          android: ports.engineeringCapabilities.android === true,
        };
      }
      if (ports.models) {
        bridges.models = ports.models;
        const reviewer = (ports.models as Models & { reviewPermissionAction?: PermissionAutoReviewer })
          .reviewPermissionAction;
        if (reviewer && !('permissionAutoReviewer' in ports)) bridges.permissionAutoReviewer = reviewer;
      }
      if ('compactionSummarizer' in ports) bridges.compactionSummarizer = ports.compactionSummarizer;
      if ('skillLearningSynthesizer' in ports) bridges.skillLearningSynthesizer = ports.skillLearningSynthesizer;
      if ('permissionAutoReviewer' in ports) bridges.permissionAutoReviewer = ports.permissionAutoReviewer;
      if (ports.getGlobalQuietHours) bridges.getGlobalQuietHours = ports.getGlobalQuietHours;
      if (ports.onBriefingDelivered) bridges.onBriefingDelivered = ports.onBriefingDelivered;
      if (ports.webhookRelayBridge) bridges.webhookRelay = ports.webhookRelayBridge;
      if (ports.tccGuard) bridges.tccGuard = ports.tccGuard;
    },
    startWatchers() {
      watchers.startAll();
    },
    listPublicWebhookEndpoints() {
      return webhooks.listPublicEndpointSyncEntries();
    },
    dispatchWebhook(input) {
      return webhooks.handlers['webhooks.dispatchInbound'](input) as Promise<Data>;
    },
    wakeWait(input) {
      return waits.handlers['waits.wake'](input) as Data;
    },
    searchProjectForMcp: projects.searchForMcp,
    ensureSession: bots.ensureSession,
    createChatSession: bots.createChatSession,
    submitChannelMessage: bots.submitChannelMessage,
    mirrorChannelScheduledPush: bots.mirrorChannelScheduledPush,
    appendSteeredMessage: bots.appendSteeredMessage,
    resolveSteerContext(run, text) {
      return resolveRunContextMentions(run, text);
    },
    startFlowWithOrigin: flows.start,
    startComputerUseIfEnabled: computer.startIfEnabled,
    startIdleSessionSweep: () => bots.startIdleSessionSweep?.(),
    onBackgroundPreCompactionSettingChanged: (enabled: boolean) =>
      bots.onBackgroundPreCompactionSettingChanged?.(enabled),
    onAiAutoReviewSettingChanged: (enabled: boolean) => {
      if (!enabled) tools.clearAutoReviewCache();
    },
    setBrowserDockHostWindow: (win: Electron.BrowserWindow | null) => browser.setDockHostWindow?.(win),
    closeBrowserDock: () => browser.closeDock?.({ includeDetached: true }),
    async close() {
      bots.close();
      sessionTitle.dispose();
      botTasks.coalescer.dispose();
      reviews.close();
      tools.close();
      flowBuilder.dispose();
      watchers.close();
      webhooks.close();
      skills.close();
      mcp.close();
      workspaceFiles.close();
      projects.closeWatchers();
      semantic.indexer.close();
      await Promise.allSettled([skillLearningSuggestions.close(), browser.close(), computer.close()]);
    },
    resolveWorkspacePath: workspaceFiles.resolveApprovedPath,
    resolveProjectFilePath: projects.resolveFilePath,
    releaseWatcherOwner(ownerKey: string) {
      return workspaceFiles.releaseOwner(ownerKey) + projects.releaseWatcherOwner(ownerKey);
    },
    attachmentPath(ownerOrBotId, attachmentId) {
      const { meta, path } = attachments.readAttachmentFilePath(ownerOrBotId, attachmentId);
      return { path, dangerous: meta.dangerous };
    },
    stageAttachmentBuffer(params) {
      return attachments.stageBytes(params.owner, params.name, params.bytes, params.mimeType);
    },
    removeStagedAttachments(owner, attachmentIds) {
      attachments.removeUnboundAttachments(owner, attachmentIds);
    },
    readAttachmentBytes(attachmentId, owner) {
      const meta = store.get<import('../../shared/host').AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta) throw new HostError('ATTACHMENT_NOT_FOUND');
      const resolvedOwner: ObjectRef = meta.owner ?? { kind: 'bot', id: meta.botId };
      if (owner && (resolvedOwner.kind !== owner.kind || resolvedOwner.id !== owner.id)) {
        throw new HostError('ATTACHMENT_NOT_FOUND');
      }
      const bytes = attachments.readBlob(meta);
      return {
        name: meta.name,
        mimeType: meta.mimeType,
        bytes,
        owner: resolvedOwner,
      };
    },
    stageRunAttachment(run, params) {
      return attachments.stageBytes(run.request.executor, params.name, params.bytes, params.mimeType, {
        sessionId: run.request.target.sessionId,
        groupChatId: run.request.target.groupChatId,
        runId: run.id,
        ...(params.caption ? { caption: params.caption } : {}),
        ...(params.origin ? { origin: params.origin } : {}),
      });
    },
    spillRunToolOutput(runId, toolName, rawText) {
      return tools.spillToolOutput(runId, toolName, rawText);
    },
    resolveLibraryItemForLocalAction: (itemId) => library.resolveItemForLocalAction(itemId),
    invalidateLibraryWorkspaceCache: (botId) => library.invalidateWorkspaceCache(botId),
    syncScheduleRenamedSessions: (scheduleId, nextTitle) =>
      sessionTitle.syncScheduleRenamedSessions(scheduleId, nextTitle),
    tick(now) {
      followUps.tick(now);
      reviews.tick(now);
      curation.tick(now);
      flowRetrospective.tick(now);
      proactive.tick(now);
      waits.expireStale(now);
      webhooks.flushAllDueQueues(now);
    },
    async prepare(run) {
      if (run.request.trigger === 'memory_review') return reviews.prepare(run);
      if (run.request.trigger === 'memory_curation') return curation.prepare(run);
      if (run.request.trigger === 'flow_retrospective') return flowRetrospective.prepare(run);
      if (run.request.trigger === 'flow_builder') return prepareFlowBuilderRun(store, run);
      if (run.request.trigger === 'follow_up') followUps.check(run);
      const rawUserText = typeof run.request.input?.text === 'string' ? run.request.input.text : '';
      const rawContextRefs = Array.isArray(run.request.input?.contextRefs)
        ? (run.request.input.contextRefs as import('@tidehand/composer-kit').StructuredContextRef[])
        : undefined;
      const textOnly = run.request.trigger === 'bot_message' && run.request.origin?.onboardingTextOnly === true;
      const referencedContextBlock = textOnly
        ? undefined
        : await resolveRunContextMentions(run, rawUserText, rawContextRefs);
      const prepared =
        run.request.trigger === 'group_message'
          ? await groupChats.prepare(run, referencedContextBlock ? { referencedContextBlock } : undefined)
          : run.request.executor.kind === 'bot'
            ? await bots.prepare(run, referencedContextBlock ? { referencedContextBlock } : undefined)
            : flows.prepare(run);
      if (!textOnly && run.request.trigger !== 'follow_up') {
        projects.decorate(run, prepared, { contextRefs: rawContextRefs, aclStore });
        skills.decorate(run, prepared);
      }
      tools.decorate(run, prepared);
      if (
        run.request.executor.kind === 'bot' &&
        run.request.trigger === 'bot_message' &&
        run.request.target.sessionId &&
        prepared.systemSegments &&
        prepared.metadata?.nonOwner !== true
      ) {
        const compactionId =
          typeof prepared.metadata?.compactionId === 'string' && prepared.metadata.compactionId
            ? prepared.metadata.compactionId
            : 'root';
        bots.recordWarmPrefixSnapshot(run.request.target.sessionId, {
          compactionId,
          systemSegments: prepared.systemSegments,
          tools: prepared.tools,
        });
      }
      if (
        run.request.executor.kind === 'flow' &&
        typeof prepared.metadata?.projectId === 'string' &&
        prepared.metadata.projectId
      ) {
        turnChanges.setPendingProjectId(run.id, prepared.metadata.projectId);
      }
      if (
        run.request.executor.kind === 'bot' &&
        (run.request.trigger === 'bot_message' || run.request.trigger === 'group_message') &&
        run.request.target.sessionId
      ) {
        const bot = bots.get(run.request.executor.id);
        const resolvedProjectId =
          typeof prepared.metadata?.projectId === 'string' && prepared.metadata.projectId.trim()
            ? prepared.metadata.projectId.trim()
            : undefined;
        turnChanges.beginTurn({
          botId: bot.id,
          sessionId: run.request.target.sessionId,
          runId: run.id,
          anchorMessageId:
            typeof prepared.metadata?.userMessageId === 'string'
              ? prepared.metadata.userMessageId
              : typeof prepared.metadata?.triggerMessageId === 'string'
                ? prepared.metadata.triggerMessageId
                : undefined,
          workspacePath:
            (typeof prepared.metadata?.workspacePath === 'string' && prepared.metadata.workspacePath.trim()) ||
            bot.workspacePath,
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        });
      }
      return prepared;
    },
    validatePrepared(run, prepared, context) {
      if (run.request.trigger === 'memory_review') {
        reviews.validatePrepared(run, prepared);
        return;
      }
      if (run.request.trigger === 'memory_curation') {
        curation.validatePrepared(run, prepared);
        return;
      }
      if (run.request.trigger === 'flow_retrospective') {
        flowRetrospective.validatePrepared(run, prepared);
        return;
      }
      if (run.request.trigger === 'flow_builder') {
        flows.active(run.request.executor.id);
        return;
      }
      if (run.request.trigger === 'follow_up') followUps.check(run);
      assertLiveProjectScope(store, run, prepared);
      tools.validatePrepared(run, prepared, context);
      if (run.startedAt) {
        // Mid-run security liveness check: verify executor is not archived/removed from group
        // and scheduled/webhook Flows are not paused, without aborting on benign metadata edits.
        if (run.request.trigger === 'group_message') groupChats.validateActiveSecurity(run);
        else if (run.request.executor.kind === 'bot') bots.validateActiveSecurity(run);
        else {
          const flow = flows.active(run.request.executor.id);
          if (flow.paused === true && isScheduledOrWebhookFlowRun(run)) {
            throw new HostError('FLOW_PAUSED', { flowId: flow.id });
          }
        }
        return;
      }
      if (run.request.trigger === 'group_message') groupChats.validatePrepared(run, prepared);
      else if (run.request.executor.kind === 'bot') bots.validatePrepared(run, prepared);
      else if (flows.active(run.request.executor.id).version !== prepared.metadata?.definitionVersion) {
        throw new HostError('FLOW_DEFINITION_CHANGED');
      }
      skills.validatePrepared(run, prepared);
    },
    settle(
      run: Run,
      prepared: PreparedRun | undefined,
      options?: { commitSettledRun?: (patch?: Partial<Run>) => Run },
    ): Partial<Run> | undefined {
      const commit = (patch?: Partial<Run>): Run =>
        options?.commitSettledRun
          ? options.commitSettledRun(patch)
          : patch
            ? store.put<Run>(STORE_TABLES.runs, { ...run, ...patch })
            : run;
      const aux = { memory_review: reviews, memory_curation: curation, flow_retrospective: flowRetrospective }[
        run.request.trigger as 'memory_review' | 'memory_curation' | 'flow_retrospective'
      ];
      if (aux) {
        aux.settle(run, prepared);
        return void commit();
      }
      if (run.request.trigger === 'flow_builder') return void commit();
      if (run.request.trigger === 'follow_up') {
        const published = followUps.settle(run);
        if (published) {
          const patch = bots.settle(run, prepared);
          commit(patch);
          return patch;
        }
        const suppressedPatch: Partial<Run> = { text: '', result: { followUpPublished: false } };
        commit(suppressedPatch);
        (store as Store & { redactRunEvents?(runId: string): void }).redactRunEvents?.(run.id);
        return suppressedPatch;
      }
      let settledRun = run;
      let patch: Partial<Run> | undefined;
      if (run.request.trigger === 'group_message') {
        turnChanges.finalizeTurn(run);
        // Commit terminal status before groupChats.settle so refreshRoundState sees this run as terminal.
        settledRun = commit();
        groupChats.settle(settledRun, prepared);
      } else if (run.request.executor.kind === 'bot') {
        turnChanges.finalizeTurn(run);
        const runForSettle =
          run.request.origin?.ephemeralSubagent === true && tools.consumeSubagentStepLimitFlag(run.id)
            ? { ...run, result: { ...(run.result ?? {}), subagentStepLimitReached: true } }
            : run;
        patch = bots.settle(runForSettle, prepared);
        settledRun = commit(patch);
      } else {
        patch = flows.settle(run, prepared);
        settledRun = commit(patch);
        flowRetrospective.onFlowRunSettled(settledRun);
      }
      tools.settle(settledRun);
      botTasks.settleRun(settledRun);
      projects.notifyRunSettled(settledRun, prepared);
      return patch;
    },
    callTool: tools.callTool,
    approveNativeTool: tools.approveNativeTool,
    controlActions,
    executeDagFlow: (execution, executeModelStep) =>
      executeDagFlowWithStreamBridge({ store, runs, execution, executeModelStep, aclStore, dataRoot: root }),
  };
}
