import type { TrackProcess } from '../runtime/process-registry';
import {
  HostError,
  type Data,
  type Domains,
  type Item,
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
import { createControlActions } from './control-actions';
import type { CompactionSummarizer } from './context';
import { createBots, type Bots } from './bots';
import { createBotTasksDomain } from './bot-collab-tools';
import { createGroupChats } from './group-chats';
import { createLibrary, type LibraryArtifactReader } from './library';
import { createFlows, type Flows } from './flows';
import { createFlowRetrospective, type FlowRetrospective } from './flow-retrospective';
import { executeDagFlow } from './flow-dag-runner';
import { createMemory } from './memory';
import { createMemoryCuration } from './memory-curation';
import { createFollowUps } from './follow-ups';
import { createReviews } from './memory-reviews';
import { createSkills } from './skills';
import { createMcp, type CreateMcpOptions, type DomainSecrets } from './mcp';
import { createMcpApps } from './mcp-apps';
import { createCalls } from './object-calls';
import { createTools } from './tools';
import { restoreMcpControlAction, restoreSkillControlAction } from './capability-settings-tools';
import { restoreBotLifecycleControlAction } from './bot-lifecycle-tools';
import { restoreSkillLifecycleControlAction } from './skill-lifecycle-tools';
import { restoreFlowUpdateControlAction } from './flow-lifecycle-tools';
import { restoreSessionControlAction } from './session-tools';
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
import { createGitWorktreeHandlers } from './git-worktrees';
import { createRegistryHandlers } from './registry';
import { createSkillRegistryHandlers } from './skill-registry';
import { createVault } from './vault';
import { createInboundWebhooks, type WebhookPublicRelayStatus } from './webhooks';
import { createProactiveDomain, type ProactiveDomain } from './proactive';
import { createWaitsDomain } from './waits';
import { createWatchersDomain } from './watchers';
import type { QuietHoursConfig } from '@tidehand/remote-protocol';
import { createPortability } from './portability';
import { createWorkspaceFiles } from './workspace-files';
import { createComposerMentions } from './composer-mentions';
import { createRemoteAclStore, resolveRunPrincipalId, type RemoteAclStore } from '../remote/acl';
import { isNonOwnerChannelDm, isNonOwnerRun } from './trusted-policy';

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
  onBotGroupsChanged?: () => void;
  onGroupChatChanged?: (groupChatId: string, groupSessionId?: string) => void;
  now?: () => number;
}

export function createDomains(
  store: Store,
  runs: Runs,
  secrets?: DomainSecrets,
  track?: TrackProcess,
  optionsOrRoot?: CreateDomainsOptions | string,
): Domains & {
  close(): Promise<void>;
  validatePrepared(run: Run, prepared: PreparedRun, context?: { toolName?: string; input?: Data }): void;
  setScheduleChangeHook(fn: (scheduleId: string, exemptRunId?: string) => void): void;
  setScheduleRunNowHook(fn: (scheduleId: string, requestId: string) => { id?: string; runId?: string }): void;
  setCodexSearchDelegate(fn: CodexSearchDelegate): void;
  setSettingsBridge(bridge: SettingsBridge): void;
  setChannelBridge(bridge: ChannelBridge): void;
  setEngineeringCapabilities(caps: EngineeringCapabilities): void;
  setCompactionSummarizer(fn: CompactionSummarizer | undefined): void;
  setGetGlobalQuietHours?(fn: () => QuietHoursConfig): void;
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
  setWebhookRelayBridge?(bridge: {
    getHostId: () => Promise<string | undefined>;
    getPublicRelayStatus: () => WebhookPublicRelayStatus;
    onPublicEndpointsChanged: () => void;
    onPublicEndpointDeleted: (endpointId: string) => void;
  }): void;
  listPublicWebhookEndpoints?(): import('@tidehand/remote-protocol').WebhookEndpointSyncEntry[];
  dispatchWebhook?(input: Data): Promise<Data> | Data;
  wakeWait?(input: Data): Data;
  submitChannelMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  startFlowWithOrigin(input: Data, origin: Data): { runId: string };
  attachmentPath(ownerOrBotId: ObjectRef | string, attachmentId: string): { path?: string; dangerous?: boolean };
  stageAttachmentBuffer(params: {
    owner: ObjectRef;
    name: string;
    mimeType?: string;
    bytes: Buffer;
  }): import('../../shared/host').AttachmentMeta;
  readAttachmentBytes(
    attachmentId: string,
    owner?: ObjectRef,
  ): { name: string; mimeType: string; bytes: Buffer; owner: ObjectRef };
  startComputerUseIfEnabled(): Promise<void>;
  controlActions: ReturnType<typeof createControlActions>;
} {
  const options: CreateDomainsOptions =
    typeof optionsOrRoot === 'string' ? { root: optionsOrRoot } : (optionsOrRoot ?? {});
  const root = options.root ?? options.browserProfileRoot;
  const aclStore = options.aclStore ?? createRemoteAclStore(store);
  let bots: Bots;
  let flows: Flows;
  let proactive!: ProactiveDomain;
  let getGlobalQuietHours: (() => QuietHoursConfig) | undefined;
  let onBriefingDeliveredHook:
    | ((params: {
        botId: string;
        botName: string;
        sessionId: string;
        count: number;
        title: string;
        summary: string;
        botNotificationLevel?: 'all' | 'needs_me' | 'muted';
      }) => void)
    | undefined;
  let watchersRef: ReturnType<typeof createWatchersDomain> | undefined;
  let webhooksRef: ReturnType<typeof createInboundWebhooks> | undefined;
  let webhookRelayBridge:
    | {
        getHostId: () => Promise<string | undefined>;
        getPublicRelayStatus: () => WebhookPublicRelayStatus;
        onPublicEndpointsChanged: () => void;
        onPublicEndpointDeleted: (endpointId: string) => void;
      }
    | undefined;
  let scheduleChangeHook: ((scheduleId: string, exemptRunId?: string) => void) | undefined;
  let scheduleRunNowHook: ((scheduleId: string, requestId: string) => { id?: string; runId?: string }) | undefined;
  let codexSearchDelegate: CodexSearchDelegate | undefined;
  let settingsBridge: SettingsBridge | undefined;
  let channelBridge: ChannelBridge | undefined = options.channelBridge;
  let compactionSummarizer: CompactionSummarizer | undefined;
  let engineeringCapabilities: EngineeringCapabilities = {
    ssh: options.engineeringCapabilities?.ssh === true,
    android: options.engineeringCapabilities?.android === true,
  };
  const memory = createMemory(store, () => bots, { ...(options.now ? { now: options.now } : {}) });
  const attachments = createAttachments(store, root, (owner) => {
    if (owner.kind === 'bot') bots.active(owner.id);
    else flows.active(owner.id);
  });
  const avatars = createAvatars(root);
  const turnChanges = createTurnChanges(
    store,
    root,
    (botId, sessionId) => {
      if (store.get('group_sessions', sessionId)) return;
      bots.getSession(botId, sessionId);
    },
    (flowId) => {
      flows.get(flowId);
    },
  );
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
      onScheduleChanged: (scheduleId) => scheduleChangeHook?.(scheduleId),
      getCompactionSummarizer: () => compactionSummarizer,
      getUserProfile: () => memory.getUserProfile(),
      onTurnSettled: (botId) => {
        reviews.maybeTriggerEventReview(botId, 'turn_milestone');
      },
      onPreCompaction: (botId) => {
        reviews.maybeTriggerEventReview(botId, 'pre_compaction');
      },
      onSessionBoundary: (botId) => {
        reviews.maybeTriggerEventReview(botId, 'session_boundary');
      },
      onProactiveSettle: (run) => proactive?.settleRun(run) ?? {},
      onBotDeleted: (botId) => {
        watchersRef?.stopForBot(botId);
        void webhooksRef?.deleteForBot(botId);
      },
      getCapabilityProbes: () => ({
        browser,
        computer,
        getEngineeringCapabilities: () => engineeringCapabilities,
        dataRoot: root,
      }),
    },
  );
  const botGroups = createBotGroups(store, {
    onChanged: options.onBotGroupsChanged,
  });
  const flowGroups = createFlowGroups(store, {
    onChanged: options.onBotGroupsChanged,
  });
  const groupChats = createGroupChats(store, runs, memory.snapshot, attachments, {
    aclStore,
    onGroupChanged: options.onGroupChatChanged,
    getCapabilityProbes: () => ({
      browser,
      computer,
      getEngineeringCapabilities: () => engineeringCapabilities,
      dataRoot: root,
    }),
  });
  let flowRetrospectiveRef: FlowRetrospective | undefined;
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
      getCapabilityProbes: () => ({
        browser,
        computer,
        getEngineeringCapabilities: () => engineeringCapabilities,
        dataRoot: root,
      }),
      hasChannelBridge: () => Boolean(channelBridge),
    },
  );
  const followUps = createFollowUps(store, runs, bots);
  const curation = createMemoryCuration(store, runs, bots, memory, {
    ...(options.now ? { now: options.now } : {}),
  });
  memory.setLatestUndoableBatchReader((botId) => curation.latestUndoableBatch(botId));
  memory.setReaddGuardHooks({
    matches: (botId, candidateText, nowMs) => curation.matchesReaddGuard(botId, candidateText, nowMs ?? Date.now()),
    record: (botId, sourceMemoryId, rawText, reason, nowMs) =>
      curation.addReaddGuard(botId, sourceMemoryId, rawText, reason, nowMs),
    clearMatching: (botId, rawText, nowMs) => curation.clearMatchingReaddGuards(botId, rawText, nowMs),
  });
  const reviews = createReviews(store, runs, bots, memory, {
    isReaddBlocked: (botId, candidateText) => Boolean(curation.matchesReaddGuard(botId, candidateText, Date.now())),
  });
  proactive = createProactiveDomain(store, runs, bots, {
    getGlobalQuietHours: () =>
      getGlobalQuietHours?.() ?? { enabled: false, start: '22:30', end: '08:00', allowUrgent: true },
    onBriefingDelivered: (params) => onBriefingDeliveredHook?.(params),
    onWatcherToggled: (watcherId, enabled) => {
      watchersRef?.handlers['watchers.setEnabled']({ id: watcherId, enabled });
    },
    onScheduleChanged: (scheduleId) => scheduleChangeHook?.(scheduleId),
    ...(options.now ? { now: options.now } : {}),
  });
  const waits = createWaitsDomain(store, runs, bots, options.now);
  const watchers = createWatchersDomain(store, runs, bots, { proactive, ...(options.now ? { now: options.now } : {}) });
  watchersRef = watchers;
  const webhooks = createInboundWebhooks(store, secrets, {
    dataRoot: root,
    ...(options.now ? { now: options.now } : {}),
    getHostId: () => webhookRelayBridge?.getHostId() ?? Promise.resolve(undefined),
    getPublicRelayStatus: () =>
      webhookRelayBridge?.getPublicRelayStatus() ?? {
        relayConnected: false,
        relayMode: 'disabled',
        relaySupportsWebhooks: false,
      },
    onPublicEndpointsChanged: () => webhookRelayBridge?.onPublicEndpointsChanged(),
    onPublicEndpointDeleted: (endpointId) => webhookRelayBridge?.onPublicEndpointDeleted(endpointId),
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
  const skills = createSkills(store, flows, { dataRoot: root, aclStore });
  const mcp = createMcp(store, secrets, track, options?.mcpOptions);
  const browser =
    options?.browser ??
    createControlledBrowser(store, options?.browserProfileRoot ?? defaultBrowserProfileRoot(), track, {
      onChange: options?.onBrowserChanged,
    });
  const computer = createComputerUse(store, options?.browserProfileRoot ?? defaultComputerProfileRoot(), {
    track,
    ...options?.computerOptions,
  });
  const calls = createCalls(store, runs, bots, flows, aclStore);
  const webSearch = createWebSearch(store, secrets, {
    codexSearchDelegate: (query, signal) =>
      codexSearchDelegate ? codexSearchDelegate(query, signal) : Promise.resolve(null),
  });
  const approvalRules = createApprovalRules(store);
  const controlActions = createControlActions(store, {
    onScheduleChanged: (scheduleId, exemptRunId) => scheduleChangeHook?.(scheduleId, exemptRunId),
    restoreMemory: (botId, memoryId, expectedVersion) => {
      memory.restoreEffective(botId, memoryId, expectedVersion);
    },
    undoDirectMemory: (botId, memoryId, expectedVersion, beforeSnapshot) => {
      memory.undoDirectSave(botId, memoryId, expectedVersion, beforeSnapshot);
    },
    restoreUserProfile: (beforeSnapshot, expectedVersion) => {
      memory.restoreUserProfile(beforeSnapshot, expectedVersion);
    },
    restoreSessionLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreSessionControlAction(store, kind, targetId, beforeSnapshot, expectedVersion);
    },
    restoreAppearance: (beforeSnapshot, expectedAfterSnapshot) => {
      if (!settingsBridge?.getAppearance || !settingsBridge?.updateAppearance) {
        throw new HostError('CONTROL_ACTION_UNSUPPORTED');
      }
      if (expectedAfterSnapshot) {
        const currentPref = settingsBridge.getAppearance().preference;
        const { version: _ignored, ...currentWithoutVersion } = currentPref;
        if (JSON.stringify(currentWithoutVersion) !== JSON.stringify(expectedAfterSnapshot)) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'Appearance settings were modified again and cannot be undone here.',
          });
        }
      }
      settingsBridge.updateAppearance(beforeSnapshot);
    },
    restoreDesktopSettings: (section, beforeSnapshot, expectedVersion) => {
      if (!settingsBridge) throw new HostError('CONTROL_ACTION_UNSUPPORTED');
      if (section === 'language' && settingsBridge.setLanguage) {
        const prevLang = beforeSnapshot.language;
        if (prevLang !== 'en' && prevLang !== 'zh-CN') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.setLanguage(prevLang, expectedVersion);
        return;
      }
      if (section === 'notifications' && settingsBridge.updateNotifications) {
        const prev = beforeSnapshot.notifications;
        if (!prev || typeof prev !== 'object') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateNotifications(prev as Record<string, boolean>, expectedVersion);
        return;
      }
      if (section === 'shortcuts' && settingsBridge.updateShortcuts) {
        const prev = beforeSnapshot.shortcuts;
        if (!prev || typeof prev !== 'object' || Array.isArray(prev)) throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateShortcuts(prev as Record<string, unknown>, false, expectedVersion);
        return;
      }
      if (section === 'desktop_behavior' && settingsBridge.updateBehavior) {
        const prev = beforeSnapshot.behavior;
        if (!prev || typeof prev !== 'object') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateBehavior(prev as Record<string, boolean>, expectedVersion);
        return;
      }
      throw new HostError('CONTROL_ACTION_UNSUPPORTED');
    },
    restoreBotSettings: (botId, beforeSnapshot, expectedVersion) => {
      const current = bots.get(botId) as Data & { version: number; name: string; role: string };
      if (current.version !== expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const nextPayload: Data = {
        id: botId,
        expectedVersion,
        name: typeof beforeSnapshot.name === 'string' ? beforeSnapshot.name : current.name,
        role: current.role,
      };
      if (Object.hasOwn(beforeSnapshot, 'summary')) {
        nextPayload.summary = typeof beforeSnapshot.summary === 'string' ? beforeSnapshot.summary : '';
      }
      if (Object.hasOwn(beforeSnapshot, 'permissionPolicy')) {
        nextPayload.permissionPolicy = beforeSnapshot.permissionPolicy;
      }
      if (Object.hasOwn(beforeSnapshot, 'allowShell')) {
        nextPayload.allowShell = beforeSnapshot.allowShell === true;
      }
      if (Object.hasOwn(beforeSnapshot, 'autoCompactThreshold')) {
        nextPayload.autoCompactThreshold =
          typeof beforeSnapshot.autoCompactThreshold === 'number' ? beforeSnapshot.autoCompactThreshold : null;
      }
      if (Object.hasOwn(beforeSnapshot, 'selection')) {
        nextPayload.selection = beforeSnapshot.selection ?? undefined;
      }
      bots.handlers['bots.save'](nextPayload);
      if (
        Object.hasOwn(beforeSnapshot, 'memoryReviewEnabled') ||
        Object.hasOwn(beforeSnapshot, 'memoryReviewCadence')
      ) {
        const currentReview = store.get<Item & { version?: number; enabled?: boolean; cadence?: string }>(
          'memory_review_settings',
          botId,
        );
        if (currentReview) {
          store.put('memory_review_settings', {
            ...currentReview,
            version: (currentReview.version ?? 0) + 1,
            ...(typeof beforeSnapshot.memoryReviewEnabled === 'boolean'
              ? { enabled: beforeSnapshot.memoryReviewEnabled }
              : {}),
            ...(typeof beforeSnapshot.memoryReviewCadence === 'string'
              ? { cadence: beforeSnapshot.memoryReviewCadence }
              : {}),
          });
        }
      }
    },
    restoreMcpSettings: (serverId, beforeSnapshot, expectedVersion) => {
      restoreMcpControlAction(
        {
          store,
          mcp,
          bindMcpServer: (bindInput) => tools.handlers['tools.bindServer'](bindInput) as Data,
          unbindMcpServer: (unbindInput) => tools.handlers['tools.unbindServer'](unbindInput) as Data,
        },
        serverId,
        beforeSnapshot,
        expectedVersion,
      );
    },
    restoreSkillSettings: (skillId, beforeSnapshot, expectedVersion) => {
      restoreSkillControlAction({ store, skills }, skillId, beforeSnapshot, expectedVersion);
    },
    restoreBotLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreBotLifecycleControlAction({
        store,
        bots,
        botGroups,
        kind,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
        onScheduleChanged: (scheduleId) => scheduleChangeHook?.(scheduleId),
      });
    },
    restoreSkillLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreSkillLifecycleControlAction({
        store,
        skills,
        kind,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
        dataRoot: root,
      });
    },
    restoreFlowUpdate: (targetId, beforeSnapshot, expectedVersion) => {
      restoreFlowUpdateControlAction({
        store,
        flows,
        skills,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
      });
    },
  });
  const vault = createVault(store, secrets);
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
    skills,
    vault,
    getChannelBridge: () => channelBridge,
    getEngineeringCapabilities: () => engineeringCapabilities,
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
      ...(settingsBridge ?? {}),
      getBrowserSettings: () => browser.settingsView(),
      getComputerUseSettings: () => computer.handlers['computer.settings']({}) as Data,
    }),
    scheduleHooks: {
      onScheduleChanged: (scheduleId, exemptRunId) => scheduleChangeHook?.(scheduleId, exemptRunId),
      onRunNow: (scheduleId, requestId) => {
        if (!scheduleRunNowHook) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: 'schedule_run_now' });
        return scheduleRunNowHook(scheduleId, requestId);
      },
    },
    proactive,
    waits,
    watchers,
    webhooks,
  });
  const workspaceFiles = createWorkspaceFiles(store, (botId) => bots.active(botId));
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
  const botTasks = createBotTasksDomain(store, runs, bots);
  const globalSearch = createGlobalSearch(store, aclStore);
  const portability = createPortability(store, bots, flows);
  const mcpApps = createMcpApps(store, mcp);
  const worktreeHandlers = createGitWorktreeHandlers();
  const registryHandlers = createRegistryHandlers();
  const flowRetrospective = createFlowRetrospective({
    store,
    runs,
    flows: () => flows,
    listMcpTools: () => mcp.listTools(),
    submitToBot: (input) => bots.submit(input),
    ...(options.now ? { now: options.now } : {}),
  });
  flowRetrospectiveRef = flowRetrospective;
  const skillRegistryHandlers = createSkillRegistryHandlers();
  return {
    handlers: {
      ...bots.handlers,
      ...proactive.handlers,
      ...waits.handlers,
      ...watchers.handlers,
      ...botTasks.handlers,
      ...botGroups.handlers,
      ...flowGroups.handlers,
      ...groupChats.handlers,
      ...attachments.handlers,
      ...avatars.handlers,
      ...workspaceFiles.handlers,
      ...composerMentions.handlers,
      ...library.handlers,
      ...globalSearch.handlers,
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
      ...memory.handlers,
      ...curation.handlers,
      ...followUps.handlers,
      ...reviews.handlers,
      ...skills.handlers,
      ...mcp.handlers,
      ...browser.handlers,
      ...computer.handlers,
      ...webSearch.handlers,
      ...calls.handlers,
      ...tools.handlers,
      'ssh.listHosts': async () => {
        const summary = await listCombinedSshHosts(store, options.sshConfigDiscover);
        return {
          enabled: engineeringCapabilities.ssh === true,
          ...summary,
        };
      },
    },
    setScheduleChangeHook(fn) {
      scheduleChangeHook = fn;
    },
    setScheduleRunNowHook(fn) {
      scheduleRunNowHook = fn;
    },
    setCodexSearchDelegate(fn) {
      codexSearchDelegate = fn;
    },
    setSettingsBridge(bridge) {
      settingsBridge = bridge;
    },
    setChannelBridge(bridge) {
      channelBridge = bridge;
    },
    setEngineeringCapabilities(caps) {
      engineeringCapabilities = {
        ssh: caps.ssh === true,
        android: caps.android === true,
      };
    },
    setCompactionSummarizer(fn) {
      compactionSummarizer = fn;
    },
    setGetGlobalQuietHours(fn) {
      getGlobalQuietHours = fn;
    },
    setOnBriefingDelivered(fn) {
      onBriefingDeliveredHook = fn;
    },
    startWatchers() {
      watchers.startAll();
    },
    setWebhookRelayBridge(bridge) {
      webhookRelayBridge = bridge;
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
    ensureSession: bots.ensureSession,
    submitChannelMessage: bots.submitChannelMessage,
    appendSteeredMessage: bots.appendSteeredMessage,
    startFlowWithOrigin: flows.start,
    startComputerUseIfEnabled: computer.startIfEnabled,
    async close() {
      watchers.close();
      webhooks.close();
      skills.close();
      mcp.close();
      await Promise.allSettled([browser.close(), computer.close()]);
    },
    attachmentPath(ownerOrBotId, attachmentId) {
      const { meta, path } = attachments.readAttachmentFilePath(ownerOrBotId, attachmentId);
      return { path, dangerous: meta.dangerous };
    },
    stageAttachmentBuffer(params) {
      return attachments.stageBytes(params.owner, params.name, params.bytes, params.mimeType);
    },
    readAttachmentBytes(attachmentId, owner) {
      const meta = store.get<import('../../shared/host').AttachmentMeta>('attachments', attachmentId);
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
    resolveLibraryItemForLocalAction(itemId) {
      return library.resolveItemForLocalAction(itemId);
    },
    invalidateLibraryWorkspaceCache(botId) {
      library.invalidateWorkspaceCache(botId);
    },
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
      if (run.request.trigger === 'follow_up') followUps.check(run);
      const prepared =
        run.request.trigger === 'group_message'
          ? groupChats.prepare(run)
          : run.request.executor.kind === 'bot'
            ? await bots.prepare(run)
            : flows.prepare(run);
      if (run.request.trigger !== 'follow_up') skills.decorate(run, prepared);
      if (
        run.request.executor.kind === 'bot' &&
        (run.request.trigger === 'bot_message' || run.request.trigger === 'group_message')
      ) {
        const rawUserText = typeof run.request.input?.text === 'string' ? run.request.input.text : '';
        const rawContextRefs = Array.isArray(run.request.input?.contextRefs)
          ? (run.request.input.contextRefs as import('@tidehand/composer-kit').StructuredContextRef[])
          : undefined;
        const alreadyBoundSkillIds = new Set<string>(
          Array.isArray(prepared.metadata?.skills)
            ? (prepared.metadata.skills as Array<{ id?: string; mode?: 'inline' | 'catalog' }>)
                // Only treat inline-injected skills as already present in the system prompt;
                // catalog-only opt-out skills still need full content loaded when explicitly @mentioned.
                .filter((s) => s.mode !== 'catalog')
                .map((s) => s.id)
                .filter((v): v is string => typeof v === 'string')
            : [],
        );
        const principalId =
          typeof run.request.origin?.principalId === 'string' ? run.request.origin.principalId : undefined;
        const principalPolicy = aclStore.resolvePolicy(resolveRunPrincipalId(run));
        const nonOwnerRun = isNonOwnerRun(run, principalPolicy);
        const nonOwnerChannelDm = isNonOwnerChannelDm(run);
        const contextBlock = await composerMentions.resolveContextMentions({
          botId: run.request.executor.id,
          groupChatId: run.request.target.groupChatId,
          isGroupChat: run.request.trigger === 'group_message',
          rawText: rawUserText,
          contextRefs: rawContextRefs,
          principalId,
          nonOwnerRun,
          nonOwnerChannelDm,
          alreadyBoundSkillIds,
        });
        if (contextBlock) {
          const lastUser = [...prepared.messages].reverse().find((m) => m.role === 'user');
          if (lastUser) {
            lastUser.content = `${contextBlock}\n\n${lastUser.content}`;
            if (Array.isArray(lastUser.parts) && lastUser.parts.length > 0) {
              const firstText = lastUser.parts.find((p) => p.type === 'text');
              if (firstText && firstText.type === 'text') {
                firstText.text = `${contextBlock}\n\n${firstText.text}`;
              }
            }
          }
        }
      }
      tools.decorate(run, prepared);
      if (
        run.request.executor.kind === 'bot' &&
        (run.request.trigger === 'bot_message' || run.request.trigger === 'group_message') &&
        run.request.target.sessionId
      ) {
        const bot = bots.get(run.request.executor.id);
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
          workspacePath: bot.workspacePath,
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
      if (run.request.trigger === 'follow_up') followUps.check(run);
      tools.validatePrepared(run, prepared, context);
      if (run.startedAt) return;
      if (run.request.trigger === 'group_message') groupChats.validatePrepared(run, prepared);
      else if (run.request.executor.kind === 'bot') bots.validatePrepared(run, prepared);
      else if (flows.active(run.request.executor.id).version !== prepared.metadata?.definitionVersion) {
        throw new HostError('FLOW_DEFINITION_CHANGED');
      }
      skills.validatePrepared(run, prepared);
    },
    settle(run, prepared) {
      if (run.request.trigger === 'memory_review') {
        reviews.settle(run, prepared);
        return;
      }
      if (run.request.trigger === 'memory_curation') {
        curation.settle(run, prepared);
        return;
      }
      if (run.request.trigger === 'flow_retrospective') {
        flowRetrospective.settle(run, prepared);
        return;
      }
      if (run.request.trigger === 'follow_up') {
        const published = followUps.settle(run);
        if (published) bots.settle(run, prepared);
        else {
          store.put<Run>('runs', { ...run, text: '', result: { followUpPublished: false } });
          (store as Store & { redactRunEvents?(runId: string): void }).redactRunEvents?.(run.id);
        }
        return;
      }
      if (run.request.trigger === 'group_message') {
        turnChanges.finalizeTurn(run);
        groupChats.settle(run, prepared);
      } else if (run.request.executor.kind === 'bot') {
        turnChanges.finalizeTurn(run);
        bots.settle(run, prepared);
      } else {
        flows.settle(run, prepared);
        const settledRun = store.get<Run>('runs', run.id) ?? run;
        flowRetrospective.onFlowRunSettled(settledRun);
      }
      tools.settle(run);
      botTasks.settleRun(run);
    },
    callTool: tools.callTool,
    controlActions,
    executeDagFlow: (execution, executeModelStep) => executeDagFlow({ store, runs, execution, executeModelStep }),
  };
}
