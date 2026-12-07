/**
 * Authoritative single-source-of-truth action contract registry for TideHand's
 * host/remote RPC boundary.
 *
 * Declares every remote-accessible action's access tier, read/write kind,
 * capability gate, single-flight coalescing eligibility, timeout override, and
 * compile-time input/output DTOs in one place. `allowlist.ts` derives all
 * compatibility sets, maps, and allowlist hashes directly from this registry.
 */

export type ActionAccessTier = 'remote_read' | 'remote_write' | 'remote_capability' | 'local_only';
export type ActionKind = 'read' | 'write';

export const DEFAULT_REMOTE_RPC_TIMEOUT_MS = 20_000;

export interface ActionContract<
  TName extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
> {
  readonly action: TName;
  readonly kind: ActionKind;
  readonly access: ActionAccessTier;
  readonly capability?: string;
  readonly coalescable: boolean;
  readonly timeoutMs: number;
  /** Phantom type markers for compile-time input/output inference. */
  readonly _input?: TInput;
  readonly _output?: TOutput;
}

export function defineActionContract<
  TName extends string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
>(spec: Omit<ActionContract<TName, TInput, TOutput>, '_input' | '_output'>): ActionContract<TName, TInput, TOutput> {
  return Object.freeze({ ...spec });
}

interface RemoteContractEntrySpec {
  readonly kind: ActionKind;
  readonly access: 'remote_read' | 'remote_write' | 'remote_capability';
  readonly capability?: string;
  readonly coalescable?: boolean;
  readonly timeoutMs?: number;
}

const read = (opts?: { coalescable?: boolean; timeoutMs?: number }): RemoteContractEntrySpec => ({
  kind: 'read',
  access: 'remote_read',
  ...(opts?.coalescable ? { coalescable: true } : {}),
  ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
});

const write = (opts?: { timeoutMs?: number }): RemoteContractEntrySpec => ({
  kind: 'write',
  access: 'remote_write',
  ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
});

const capRead = (
  capability: string,
  opts?: { coalescable?: boolean; timeoutMs?: number },
): RemoteContractEntrySpec => ({
  kind: 'read',
  access: 'remote_capability',
  capability,
  ...(opts?.coalescable ? { coalescable: true } : {}),
  ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
});

const capWrite = (capability: string, opts?: { timeoutMs?: number }): RemoteContractEntrySpec => ({
  kind: 'write',
  access: 'remote_capability',
  capability,
  ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
});

/**
 * Single authoritative declaration of every remote-accessible host RPC action.
 * Never duplicate action names in `allowlist.ts`; add/update entries here only.
 */
const REMOTE_ACTION_SPECS = {
  // Tier A: P0 read-only actions (all outputs pass through the host remote projector)
  'bots.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'bots.get': read(),
  'conversations.list': read({ timeoutMs: 12_000 }),
  'conversations.page': read({ timeoutMs: 12_000 }),
  'conversations.search': read(),
  'conversations.context': read(),
  'conversations.exportMarkdown': read(),
  'conversations.deletePreview': read(),
  'memory.list': read(),
  'memory.search': read(),
  'memory.budget': read(),
  'followUps.list': read(),
  'flows.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'flows.get': read(),
  'flows.history': read(),
  'flows.version': read(),
  'flows.exportMarkdown': read(),
  'schedules.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'schedules.occurrences': read(),
  'runs.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'runs.get': read(),
  'runs.events': read(),
  'runs.children': read(),
  'runs.steerCapability': read(),
  'attention.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'attention.getFullPayload': read(),
  'models.list': read({ coalescable: true }),
  'appearance.get': read(),
  'avatars.get': read({ coalescable: true }),
  'attachments.list': read(),
  'artifacts.list': read(),
  'turnChanges.list': read(),
  'turnChanges.get': read(),
  'controlActions.list': read(),
  'remote.transferPullChunk': read(),
  'remote.hostSummary': read({ coalescable: true, timeoutMs: 12_000 }),
  'models.readinessSummary': read(),
  'onboarding.probe': read(),
  'onboarding.templates': read(),

  // Tier B: P0 controlled write actions (all tagged with remote_mobile origin and guardrails)
  'conversations.create': write(),
  'conversations.rename': write(),
  'conversations.archive': write(),
  'conversations.restore': write(),
  'conversations.send': write(),
  'conversations.retry': write(),
  'conversations.editAndResend': write(),
  'conversations.compact': write({ timeoutMs: 300_000 }),
  'conversations.setPlanMode': write(),
  'conversations.fork': write(),
  'runs.cancel': write(),
  'runs.updateQueued': write(),
  'runs.lockQueuedEdit': write(),
  'runs.reorderQueued': write(),
  'runs.steerActive': write(),
  'runs.promoteQueuedToSteer': write(),
  'attention.respond': write(),
  'mcpApps.recordA2uiAction': write(),
  'followUps.respond': write(),
  'followUps.ignore': write(),
  'followUps.close': write(),
  'flows.start': write(),
  'flows.rerun': write(),
  'flows.handoffToBot': write(),
  'schedules.setEnabled': write(),
  'schedules.runNow': write(),
  'remote.switchOfferRespond': write(),
  'remote.transferInit': write(),
  'remote.transferCommit': write(),
  'remote.transferCancel': write(),
  'remote.botSelectModel': write(),
  'avatars.upload': write(),
  'controlActions.undo': write(),

  // Tier C: P1 capability-gated actions enabled only when both peers advertise the capability
  'turnChanges.applyAction': capWrite('diff-v1', { timeoutMs: 90_000 }),
  'conversations.rewindPreview': capRead('diff-v1'),
  'conversations.rewindCommit': capWrite('diff-v1', { timeoutMs: 90_000 }),
  'workspace.listFiles': capRead('diff-v1'),
  'remote.workspaceReadFile': capRead('diff-v1'),
  'dictation.transcribe': capWrite('voice-host-stt-v1', { timeoutMs: 60_000 }),
  'remote.pushRegister': capWrite('push-seal-v1'),
  'remote.pushUnregister': capWrite('push-seal-v1'),
  'remote.getPushPreferences': capRead('push-seal-v1'),
  'remote.setPushNotificationLevel': capWrite('push-seal-v1'),
  'remote.testPush': capWrite('push-seal-v1'),
  'remote.syncSnapshot': capRead('sync-v1'),
  'conversations.openBot': capRead('delta-sync-v1', { coalescable: true, timeoutMs: 12_000 }),

  // BOT Grouping & Host-synced sidebar preferences (bot-groups-v1)
  'botGroups.list': capRead('bot-groups-v1', { coalescable: true, timeoutMs: 12_000 }),
  'botGroups.create': capWrite('bot-groups-v1'),
  'botGroups.rename': capWrite('bot-groups-v1'),
  'botGroups.reorder': capWrite('bot-groups-v1'),
  'botGroups.assign': capWrite('bot-groups-v1'),
  'botGroups.delete': capWrite('bot-groups-v1'),
  'sidebarPrefs.get': capRead('bot-groups-v1'),
  'sidebarPrefs.togglePin': capWrite('bot-groups-v1'),
  'sidebarPrefs.setSortMode': capWrite('bot-groups-v1'),
  'sidebarPrefs.reorder': capWrite('bot-groups-v1'),

  // Flow Grouping (flow-groups-v1)
  'flowGroups.list': capRead('flow-groups-v1', { coalescable: true, timeoutMs: 12_000 }),
  'flowGroups.create': capWrite('flow-groups-v1'),
  'flowGroups.rename': capWrite('flow-groups-v1'),
  'flowGroups.reorder': capWrite('flow-groups-v1'),
  'flowGroups.assign': capWrite('flow-groups-v1'),
  'flowGroups.delete': capWrite('flow-groups-v1'),

  // Native Multi-BOT Group Chats (group-chat-v1)
  'groupChats.list': capRead('group-chat-v1', { coalescable: true, timeoutMs: 12_000 }),
  'groupChats.get': capRead('group-chat-v1'),
  'groupChats.sessions.list': capRead('group-chat-v1', { timeoutMs: 12_000 }),
  'groupChats.messages.page': capRead('group-chat-v1', { timeoutMs: 12_000 }),
  'groupChats.rounds.get': capRead('group-chat-v1'),
  'groupChats.sessions.create': capWrite('group-chat-v1'),
  'groupChats.send': capWrite('group-chat-v1'),
  'groupChats.cancelRound': capWrite('group-chat-v1'),
  'groupChats.cancelMemberRun': capWrite('group-chat-v1'),
  'groupChats.retry': capWrite('group-chat-v1'),
  'groupChats.save': capWrite('group-chat-v1'),
  'groupChats.updateMembers': capWrite('group-chat-v1'),
  'groupChats.archive': capWrite('group-chat-v1'),
  'groupChats.restore': capWrite('group-chat-v1'),
  'groupChats.deletePreview': capRead('group-chat-v1'),
  'groupChats.delete': capWrite('group-chat-v1'),
  'groupChats.createFromBot': capWrite('group-chat-v1'),

  // Mobile core creation, management & media alignment (mobile-manage-v1)
  'remote.botCreate': capWrite('mobile-manage-v1'),
  'remote.botUpdate': capWrite('mobile-manage-v1'),
  'remote.botArchive': capWrite('mobile-manage-v1'),
  'remote.botRestore': capWrite('mobile-manage-v1'),
  'remote.botDeletePreview': capRead('mobile-manage-v1'),
  'remote.botDelete': capWrite('mobile-manage-v1'),
  'flows.templates': capRead('mobile-manage-v1'),
  'flows.setPaused': capWrite('mobile-manage-v1'),
  'flows.saveLayout': capWrite('mobile-manage-v1'),
  'flows.applyOps': capWrite('mobile-manage-v1'),
  'flows.rollbackVersion': capWrite('mobile-manage-v1'),
  'flows.retrospective.list': capRead('unified-inbox-v1'),
  'flows.retrospective.trigger': capWrite('unified-inbox-v1'),
  'flows.retrospective.apply': capWrite('unified-inbox-v1'),
  'flows.retrospective.rollback': capWrite('unified-inbox-v1'),
  'flows.retrospective.dismiss': capWrite('unified-inbox-v1'),
  'flows.retrospective.undo': capWrite('unified-inbox-v1'),
  'flows.retrospective.handoffToBot': capWrite('unified-inbox-v1'),
  'flows.exportFile': capRead('mobile-manage-v1'),
  'flows.importFile': capWrite('mobile-manage-v1'),
  'remote.flowSave': capWrite('mobile-manage-v1'),
  'remote.flowArchive': capWrite('mobile-manage-v1'),
  'remote.flowRestore': capWrite('mobile-manage-v1'),
  'remote.flowDelete': capWrite('mobile-manage-v1'),
  'schedules.preview': capRead('mobile-manage-v1'),
  'remote.scheduleSave': capWrite('mobile-manage-v1'),
  'remote.scheduleDelete': capWrite('mobile-manage-v1'),
  'memory.save': capWrite('mobile-manage-v1'),
  'memory.delete': capWrite('mobile-manage-v1'),
  'profile.get': capRead('mobile-manage-v1'),
  'profile.save': capWrite('mobile-manage-v1'),
  'memory.candidates': capRead('mobile-manage-v1'),
  'memory.applyCandidate': capWrite('mobile-manage-v1'),
  'memory.rejectCandidate': capWrite('mobile-manage-v1'),
  'conversations.askSideQuestion': capWrite('mobile-manage-v1'),
  'conversations.delete': capWrite('mobile-manage-v1'),
  'conversations.deleteMessage': capWrite('mobile-manage-v1'),
  'botTasks.list': capRead('mobile-manage-v1'),
  'botTasks.cancel': capWrite('mobile-manage-v1'),

  // Global cross-entity search with M18 ACL filtering (search-v1)
  'search.global': capRead('search-v1', { coalescable: true }),

  // Read-only usage analytics & personal quota inspection (usage-v1)
  'usage.dashboard': capRead('usage-v1', { coalescable: true }),
  'usage.summary': capRead('usage-v1', { coalescable: true }),
  'usage.breakdown': capRead('usage-v1', { coalescable: true }),
  'usage.quotas': capRead('usage-v1', { coalescable: true }),

  // Desensitized MCP/Skill light management & workspace tree (capabilities-manage-v1)
  'tools.list': capRead('capabilities-manage-v1', { coalescable: true }),
  'tools.listOptOuts': capRead('capabilities-manage-v1', { coalescable: true }),
  'tools.clearOptOuts': capWrite('capabilities-manage-v1'),
  'tools.bindServer': capWrite('capabilities-manage-v1'),
  'tools.unbindServer': capWrite('capabilities-manage-v1'),
  'tools.setEnabled': capWrite('capabilities-manage-v1', { timeoutMs: 45_000 }),
  'skills.list': capRead('capabilities-manage-v1', { coalescable: true }),
  'skills.listSystem': capRead('capabilities-manage-v1', { coalescable: true }),
  'skills.listForExecutor': capRead('capabilities-manage-v1', { coalescable: true }),
  'skills.inspect': capRead('capabilities-manage-v1', { coalescable: true }),
  'skills.listOptOuts': capRead('capabilities-manage-v1', { coalescable: true }),
  'skills.clearOptOuts': capWrite('capabilities-manage-v1'),
  'skills.bind': capWrite('capabilities-manage-v1'),
  'skills.unbind': capWrite('capabilities-manage-v1'),
  'skills.setEnabled': capWrite('capabilities-manage-v1'),
  'computer.listOptOuts': capRead('capabilities-manage-v1', { coalescable: true }),
  'channels.list': capRead('capabilities-manage-v1', { coalescable: true, timeoutMs: 12_000 }),
  'workspace.tree': capRead('capabilities-manage-v1', { coalescable: true }),

  // Unified composer @ mentions & per-conversation status/actions (composer-ux-v1)
  'composer.mentionCatalog': capRead('composer-ux-v1', { coalescable: true }),
  'conversations.setPinned': capWrite('composer-ux-v1'),
  'conversations.markRead': capWrite('composer-ux-v1'),
  'groupChats.sessions.rename': capWrite('composer-ux-v1'),
  'groupChats.sessions.setPinned': capWrite('composer-ux-v1'),
  'groupChats.sessions.markRead': capWrite('composer-ux-v1'),
  'groupChats.sessions.archive': capWrite('composer-ux-v1'),
  'groupChats.sessions.restore': capWrite('composer-ux-v1'),
  'groupChats.sessions.delete': capWrite('composer-ux-v1'),

  // Workspace Library aggregation, lightweight preview & cross-bot reuse (library-v1)
  'library.list': capRead('library-v1'),
  'library.get': capRead('library-v1'),
  'library.preview': capRead('library-v1'),
  'library.stageToTarget': capWrite('library-v1'),

  // Proactive BOT check-ins, Quiet Hours, watchers, waits & feedback actions (proactive-v1)
  'proactive.getConfig': capRead('proactive-v1'),
  'proactive.saveConfig': capWrite('proactive-v1'),
  'proactive.listAuditLogs': capRead('proactive-v1'),
  'proactive.listBriefings': capRead('proactive-v1'),
  'proactive.feedbackAction': capWrite('proactive-v1'),
  'proactive.runCheckNow': capWrite('proactive-v1'),
  'watchers.list': capRead('proactive-v1'),
  'watchers.setEnabled': capWrite('proactive-v1'),
  'waits.list': capRead('proactive-v1'),
  'waits.close': capWrite('proactive-v1'),
  'webhooks.list': capRead('proactive-v1'),
  'bots.setNotificationLevel': capWrite('proactive-v1'),
  'settings.getQuietHours': capRead('proactive-v1'),
  'settings.setQuietHours': capWrite('proactive-v1'),

  // Lightweight Owner-only inbound webhook management for Mobile (webhook-remote-v1)
  'webhooks.getRelayStatus': capRead('webhook-remote-v1'),
  'webhooks.listDeliveries': capRead('webhook-remote-v1'),
  'webhooks.setEnabled': capWrite('webhook-remote-v1'),
  'webhooks.rotateUrl': capWrite('webhook-remote-v1'),

  // Memory overflow, pinning, expiry, soft-archiving & batch curation undo (memory-lifecycle-v1)
  'memory.setTier': capWrite('memory-lifecycle-v1'),
  'memory.setPinned': capWrite('memory-lifecycle-v1'),
  'memory.setExpiry': capWrite('memory-lifecycle-v1'),
  'memory.restoreRetired': capWrite('memory-lifecycle-v1'),
  'memory.curationHistory': capRead('memory-lifecycle-v1'),
  'memory.curateNow': capWrite('memory-lifecycle-v1', { timeoutMs: 60_000 }),
  'memory.previewUndoCurationBatch': capRead('memory-lifecycle-v1'),
  'memory.undoCurationBatch': capWrite('memory-lifecycle-v1'),
  'memory.curationSettings': capRead('memory-lifecycle-v1'),
  'memory.saveCurationSettings': capWrite('memory-lifecycle-v1'),

  // Unified Inbox expansion & flat batch processing (unified-inbox-v1)
  'inbox.snapshot': capRead('unified-inbox-v1', { coalescable: true, timeoutMs: 12_000 }),
  'inbox.dismiss': capWrite('unified-inbox-v1'),
  'inbox.undismiss': capWrite('unified-inbox-v1'),
  'inbox.batchAction': capWrite('unified-inbox-v1', { timeoutMs: 30_000 }),
  'inbox.markAllRead': capWrite('unified-inbox-v1'),
  'inbox.undo': capWrite('unified-inbox-v1'),

  // Owner-only read-only host health & workspace settings overview (settings-overview-v1)
  'settings.getOverview': capRead('settings-overview-v1'),

  // Owner-only guided onboarding & zero-config free model activation (onboarding-v1)
  'onboarding.planBlueprint': capWrite('onboarding-v1'),
  'onboarding.commitBlueprint': capWrite('onboarding-v1'),
  'models.connectFreeOpenCode': capWrite('onboarding-v1'),
  'remote.openDesktopSettings': capWrite('onboarding-v1'),

  // Owner-only remote RFC 8628 Device Code model sign-in (device-oauth-v1, tokens stay on Host)
  'models.startRemoteDeviceOAuth': capWrite('device-oauth-v1'),
  'models.oauthStatus': capRead('device-oauth-v1'),
  'models.cancelOAuth': capWrite('device-oauth-v1'),
  'models.commitOAuthConnection': capWrite('device-oauth-v1'),
} as const satisfies Record<string, RemoteContractEntrySpec>;

export type RemoteActionName = keyof typeof REMOTE_ACTION_SPECS;

/**
 * Tier D: Permanently forbidden desktop-only actions documented explicitly for
 * security audits and regression tests. Never add these to `REMOTE_ACTION_SPECS`.
 */
export const REMOTE_DENIED_DESKTOP_ACTIONS = [
  'files.select',
  'files.selectMultiple',
  'files.saveText',
  'artifacts.export',
  'artifacts.read',
  'bots.save',
  'bots.revealWorkspace',
  'attachments.stageFromPath',
  'attachments.reveal',
  'library.revealOrOpen',
  'settings.revealData',
  'settings.openLoginItemsSettings',
  'settings.updateNotifications',
  'links.open',
  'apps.openDocs',
  'apps.openMacAutomation',
  'apps.openMacPrivacy',
  'models.openProviderDocs',
  'models.saveConnection',
  'models.login',
  'models.submitAntigravityCode',
  'models.startOAuth',
  'models.disconnect',
  'models.commitProviderImport',
  'models.updateRuntimePreferences',
  'models.setRuntimeSource',
  'models.updateRuntime',
  'models.updateAllRuntimes',
  'models.testConnection',
  'models.setModelsVisibility',
  'tools.save',
  'tools.delete',
  'tools.oauthStart',
  'tools.retrustCommand',
  'tools.previewImport',
  'tools.importConfig',
  'tools.exportConfig',
  'tools.discoverLocalConfigs',
  'skills.add',
  'skills.remove',
  'channels.save',
  'channels.delete',
  'localApi.setEnabled',
  'localApi.createToken',
  'localApi.health',
  'webSearch.test',
  'computer.cancelInstall',
  'grants.save',
  'grants.revoke',
  'approvalRules.list',
  'approvalRules.delete',
  'appearance.importTheme',
  'appearance.exportTheme',
  'mcpApps.registerView',
  'artifactSandbox.registerView',
  'remote.getState',
  'remote.setEnabled',
  'remote.setHostName',
  'remote.setKeepAwake',
  'remote.setRelayMode',
  'remote.setRelayProxyMode',
  'remote.setRelayEnv',
  'remote.probeRelay',
  'remote.startLocalRelay',
  'remote.stopLocalRelay',
  'remote.setPushDeliveryMode',
  'remote.startPairing',
  'remote.cancelPairing',
  'remote.decidePairing',
  'remote.revokeDevice',
  'remote.setDeviceEnabled',
  'remote.renameDevice',
  'remote.disconnectAll',
  'remote.listAuditLogs',
  'remote.listPrincipals',
  'remote.savePrincipal',
  'remote.deletePrincipal',
  'remote.assignDevicePrincipal',
] as const;

function buildRemoteActionContracts(): Readonly<Record<string, ActionContract>> {
  const contracts: Record<string, ActionContract> = Object.create(null);
  for (const [action, spec] of Object.entries(REMOTE_ACTION_SPECS)) {
    contracts[action] = defineActionContract({
      action,
      kind: spec.kind,
      access: spec.access,
      ...(spec.capability ? { capability: spec.capability } : {}),
      coalescable: spec.kind === 'read' && spec.coalescable === true,
      timeoutMs: spec.timeoutMs ?? DEFAULT_REMOTE_RPC_TIMEOUT_MS,
    });
  }
  return Object.freeze(contracts);
}

/** Canonical SSoT contract table covering every remote-accessible host RPC action. */
export const REMOTE_ACTION_CONTRACTS: Readonly<Record<string, ActionContract>> = buildRemoteActionContracts();

/**
 * Resolves the authoritative `ActionContract` for a remote RPC action when permitted
 * under the negotiated capability set, or returns `undefined` if denied.
 */
export function resolveRemoteActionContract(
  action: string,
  enabledCapabilities?: ReadonlySet<string>,
): ActionContract | undefined {
  if (!Object.hasOwn(REMOTE_ACTION_CONTRACTS, action)) return undefined;
  const contract = REMOTE_ACTION_CONTRACTS[action];
  if (!contract) return undefined;
  if (contract.access === 'remote_capability') {
    if (!contract.capability || !enabledCapabilities?.has(contract.capability)) return undefined;
  }
  return contract;
}

export interface BotSummaryDto {
  id: string;
  version?: number;
  name?: string;
  role?: string;
  archived?: boolean;
  permissionPolicy?: string;
  [key: string]: unknown;
}

export interface ConversationSessionDto {
  id: string;
  botId?: string;
  title?: string;
  archived?: boolean;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface FlowSummaryDto {
  id: string;
  version?: number;
  name?: string;
  goal?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface RunSummaryDto {
  id: string;
  status?: string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface AttentionItemDto {
  id: string;
  runId?: string;
  kind?: string;
  status?: string;
  [key: string]: unknown;
}

export interface ScheduleSummaryDto {
  id: string;
  name?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface ControlActionSummaryDto {
  id: string;
  kind?: string;
  summary?: string;
  undoneAt?: number;
  [key: string]: unknown;
}

export interface GroupChatSummaryDto {
  id: string;
  version?: number;
  name?: string;
  memberBotIds?: string[];
  leadBotId?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface GroupSessionSummaryDto {
  id: string;
  groupChatId?: string;
  title?: string;
  archived?: boolean;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface EntityGroupSummaryDto {
  id: string;
  version?: number;
  name?: string;
  order?: number;
  [key: string]: unknown;
}

export interface MemoryItemDto {
  id: string;
  botId?: string;
  tier?: string;
  text?: string;
  pinned?: boolean;
  [key: string]: unknown;
}

export interface InboxSnapshotDto {
  pending: Array<Record<string, unknown>>;
  unread: Array<Record<string, unknown>>;
  handled: Array<Record<string, unknown>>;
  counts: { actionable: number; unread: number; pendingTotal?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ConversationDeletePreviewDto {
  version?: number;
  messages?: number;
  messageCount?: number;
  runCount?: number;
  activeRunCount?: number;
  [key: string]: unknown;
}

export interface OkResultDto {
  ok: boolean;
}

export interface ConversationPageDto {
  items: Array<Record<string, unknown>>;
  nextBeforeSeq?: number;
  [key: string]: unknown;
}

export interface SkillOptOutDto {
  id: string;
  skillId: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  createdAt?: number;
}

export interface McpOptOutDto {
  id: string;
  serverId: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  createdAt?: number;
}

export interface ContextBreakdownDto {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
  categories: { system: number; memory: number; tools: number; skills: number; messages: number };
  messageCount: number;
  compactedCount: number;
  [key: string]: unknown;
}

export interface SkillSummaryDto {
  id: string;
  name?: string;
  description?: string;
  enabled?: boolean;
  status?: string;
  [key: string]: unknown;
}

export interface McpServerSummaryDto {
  id: string;
  name?: string;
  enabled?: boolean;
  status?: string;
  tools?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface RunEventDto {
  seq?: number;
  type?: string;
  at?: number;
  [key: string]: unknown;
}

export interface FlowVersionDto {
  version: number;
  definition?: Record<string, unknown>;
  createdAt?: number;
  [key: string]: unknown;
}

/**
 * Typed input/output contract definitions for high-frequency core host RPC actions (110+ actions).
 */
export interface CoreHostActionSchemaMap {
  // Bots
  'bots.list': { input: { includeArchived?: boolean }; output: BotSummaryDto[] };
  'bots.get': { input: { id?: string; botId?: string }; output: BotSummaryDto };
  'bots.save': { input: Record<string, unknown>; output: BotSummaryDto };
  'bots.setNotificationLevel': { input: { id?: string; botId?: string; level?: string }; output: BotSummaryDto };
  'bots.revealWorkspace': { input: { id?: string; botId?: string }; output: OkResultDto };

  // Conversations
  'conversations.list': {
    input: { botId: string; includeArchived?: boolean; origin?: Record<string, unknown> };
    output: ConversationSessionDto[];
  };
  'conversations.page': {
    input: { botId: string; sessionId: string; beforeSeq?: number; limit?: number; origin?: Record<string, unknown> };
    output: ConversationPageDto;
  };
  'conversations.search': {
    input: { botId?: string; query: string; limit?: number; origin?: Record<string, unknown> };
    output: Array<Record<string, unknown>>;
  };
  'conversations.context': {
    input: { botId: string; sessionId: string; origin?: Record<string, unknown> };
    output: ContextBreakdownDto;
  };
  'conversations.exportMarkdown': {
    input: { botId: string; sessionId: string; origin?: Record<string, unknown> };
    output: { markdown: string; title?: string; [key: string]: unknown };
  };
  'conversations.deletePreview': {
    input: { botId: string; sessionId: string };
    output: ConversationDeletePreviewDto;
  };
  'conversations.create': {
    input: { botId: string; title?: string; visibility?: 'private' | 'shared'; origin?: Record<string, unknown> };
    output: ConversationSessionDto;
  };
  'conversations.rename': {
    input: { botId: string; sessionId: string; title: string };
    output: ConversationSessionDto;
  };
  'conversations.archive': { input: { botId: string; sessionId: string }; output: ConversationSessionDto };
  'conversations.restore': { input: { botId: string; sessionId: string }; output: ConversationSessionDto };
  'conversations.delete': {
    input: { botId: string; sessionId: string; expectedVersion?: number; confirmed: boolean };
    output: { deleted: boolean; sessionId?: string };
  };
  'conversations.deleteMessage': {
    input: { botId: string; sessionId: string; messageId: string };
    output: { deleted: boolean };
  };
  'conversations.setPinned': {
    input: { botId: string; sessionId: string; pinned: boolean };
    output: ConversationSessionDto;
  };
  'conversations.markRead': {
    input: { botId: string; sessionId: string; seq?: number };
    output: ConversationSessionDto;
  };
  'conversations.setPlanMode': {
    input: { botId: string; sessionId: string; enabled: boolean };
    output: ConversationSessionDto;
  };
  'conversations.send': {
    input: {
      botId: string;
      sessionId?: string;
      requestId?: string;
      text?: string;
      attachmentIds?: string[];
      contextRefs?: unknown[];
      replyToMessageId?: string;
      modelOverride?: Record<string, unknown>;
      sessionTitle?: string;
      visibility?: 'private' | 'shared';
      origin?: Record<string, unknown>;
    };
    output: { sessionId: string; messageId: string; runId: string; [key: string]: unknown };
  };
  'conversations.retry': {
    input: {
      runId: string;
      botId?: string;
      sessionId?: string;
      requestId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { sessionId: string; runId: string; [key: string]: unknown };
  };
  'conversations.editAndResend': {
    input: {
      botId: string;
      sessionId: string;
      messageId: string;
      text: string;
      requestId?: string;
      [key: string]: unknown;
    };
    output: { sessionId: string; messageId: string; runId: string; [key: string]: unknown };
  };
  'conversations.compact': {
    input: { botId: string; sessionId: string; instructions?: string };
    output: {
      id: string;
      botId: string;
      sessionId: string;
      summary: string;
      coveredUntilSeq: number;
      beforeTokens: number;
      afterTokens: number;
      createdAt: number;
      [key: string]: unknown;
    };
  };
  'conversations.fork': {
    input: { botId: string; sessionId: string; messageId?: string; title?: string };
    output: ConversationSessionDto;
  };
  'conversations.rewindPreview': {
    input: { botId: string; sessionId: string; messageId: string };
    output: OkResultDto;
  };
  'conversations.rewindCommit': {
    input: { botId: string; sessionId: string; messageId: string; restoreFiles?: boolean };
    output: OkResultDto;
  };
  'conversations.openBot': { input: { botId: string }; output: OkResultDto };
  'conversations.askSideQuestion': {
    input: { botId: string; sessionId: string; question: string; messageId?: string; [key: string]: unknown };
    output: { answer: string; [key: string]: unknown };
  };

  // Group Chats
  'groupChats.list': { input: { includeArchived?: boolean }; output: GroupChatSummaryDto[] };
  'groupChats.get': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.save': { input: Record<string, unknown>; output: GroupChatSummaryDto };
  'groupChats.updateMembers': {
    input: { id?: string; groupChatId?: string; memberBotIds: string[]; leadBotId?: string };
    output: GroupChatSummaryDto;
  };
  'groupChats.archive': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.restore': { input: { id?: string; groupChatId?: string }; output: GroupChatSummaryDto };
  'groupChats.deletePreview': { input: { id?: string; groupChatId?: string }; output: OkResultDto };
  'groupChats.delete': { input: { id?: string; groupChatId?: string }; output: OkResultDto };
  'groupChats.createFromBot': { input: { botId: string; [key: string]: unknown }; output: GroupChatSummaryDto };
  'groupChats.sessions.list': {
    input: { groupChatId?: string; id?: string; includeArchived?: boolean; origin?: Record<string, unknown> };
    output: GroupSessionSummaryDto[];
  };
  'groupChats.sessions.create': {
    input: { groupChatId?: string; id?: string; title?: string; origin?: Record<string, unknown> };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.rename': {
    input: { groupChatId?: string; sessionId: string; title: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.setPinned': {
    input: { groupChatId?: string; sessionId: string; pinned: boolean };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.markRead': {
    input: { groupChatId?: string; sessionId: string; seq?: number };
    output: OkResultDto;
  };
  'groupChats.sessions.archive': {
    input: { groupChatId?: string; sessionId: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.restore': {
    input: { groupChatId?: string; sessionId: string };
    output: GroupSessionSummaryDto;
  };
  'groupChats.sessions.delete': {
    input: { groupChatId?: string; id?: string; groupSessionId?: string; sessionId?: string; confirmed: boolean };
    output: { deleted: boolean };
  };
  'groupChats.messages.page': {
    input: {
      groupChatId?: string;
      sessionId: string;
      beforeSeq?: number;
      limit?: number;
      origin?: Record<string, unknown>;
    };
    output: ConversationPageDto;
  };
  'groupChats.rounds.get': {
    input: { groupChatId?: string; roundId: string; [key: string]: unknown };
    output: OkResultDto;
  };
  'groupChats.send': {
    input: { groupChatId?: string; sessionId?: string; text?: string; requestId?: string; [key: string]: unknown };
    output: OkResultDto;
  };
  'groupChats.cancelRound': { input: { groupChatId?: string; roundId: string }; output: OkResultDto };
  'groupChats.cancelMemberRun': {
    input: { groupChatId?: string; roundId?: string; runId: string };
    output: OkResultDto;
  };
  'groupChats.retry': {
    input: {
      runId: string;
      requestId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { runId: string; [key: string]: unknown };
  };

  // Entity Groups
  'botGroups.list': { input: Record<string, unknown>; output: EntityGroupSummaryDto[] };
  'botGroups.create': { input: { name: string; initialMembers?: unknown[] | null }; output: EntityGroupSummaryDto };
  'botGroups.rename': {
    input: { id?: string; groupId?: string; name: string; expectedVersion?: number };
    output: EntityGroupSummaryDto;
  };
  'botGroups.reorder': { input: { orderedIds: string[] }; output: EntityGroupSummaryDto[] };
  'botGroups.assign': {
    input: {
      ref?: { kind: string; id: string };
      kind?: string;
      entityId?: string;
      botId?: string;
      groupChatId?: string;
      groupId?: string | null;
    };
    output: { ok: boolean; ref: { kind: string; id: string }; groupId: string | null };
  };
  'botGroups.delete': { input: { id?: string; groupId?: string }; output: OkResultDto };
  'flowGroups.list': { input: Record<string, unknown>; output: EntityGroupSummaryDto[] };
  'flowGroups.create': { input: { name: string }; output: EntityGroupSummaryDto };
  'flowGroups.rename': {
    input: { id?: string; groupId?: string; name: string; expectedVersion?: number };
    output: EntityGroupSummaryDto;
  };
  'flowGroups.reorder': { input: { groupIds: string[] }; output: EntityGroupSummaryDto[] };
  'flowGroups.assign': { input: { flowId?: string; id?: string; groupId?: string | null }; output: FlowSummaryDto };
  'flowGroups.delete': { input: { id?: string; groupId?: string }; output: OkResultDto };

  // Flows
  'flows.list': { input: { includeArchived?: boolean }; output: FlowSummaryDto[] };
  'flows.get': { input: { id?: string; flowId?: string }; output: FlowSummaryDto };
  'flows.history': {
    input: { id?: string; flowId?: string; limit?: number; beforeRunId?: string };
    output: RunSummaryDto[];
  };
  'flows.version': { input: { id?: string; flowId?: string; version: number }; output: FlowSummaryDto };
  'flows.exportMarkdown': {
    input: { runId: string; includeSteps?: boolean };
    output: { markdown: string; [key: string]: unknown };
  };
  'flows.start': {
    input: {
      id?: string;
      flowId?: string;
      requestId: string;
      input?: Record<string, unknown>;
      fromStepId?: string;
      onlyStepId?: string;
      modelOverride?: Record<string, unknown>;
      origin?: Record<string, unknown>;
    };
    output: { runId: string; [key: string]: unknown };
  };
  'flows.rerun': {
    input: { id?: string; flowId?: string; runId: string; requestId?: string; [key: string]: unknown };
    output: { runId: string; [key: string]: unknown };
  };
  'flows.handoffToBot': { input: { runId: string; botId?: string; [key: string]: unknown }; output: OkResultDto };
  'flows.templates': { input: Record<string, unknown>; output: Array<Record<string, unknown>> };
  'flows.setPaused': { input: { id?: string; flowId?: string; paused: boolean }; output: FlowSummaryDto };
  'flows.saveLayout': {
    input: {
      id?: string;
      flowId?: string;
      expectedVersion?: number;
      positions?: Record<string, unknown>;
      viewport?: Record<string, unknown>;
    };
    output: FlowSummaryDto;
  };
  'flows.applyOps': {
    input: { id?: string; flowId?: string; ops: unknown[]; [key: string]: unknown };
    output: FlowSummaryDto;
  };
  'flows.rollbackVersion': {
    input: { id?: string; flowId?: string; targetVersion: number; expectedVersion?: number };
    output: FlowSummaryDto;
  };

  // Runs
  'runs.list': {
    input: { botId?: string; flowId?: string; sessionId?: string; status?: string; limit?: number };
    output: RunSummaryDto[];
  };
  'runs.get': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.events': { input: { id?: string; runId?: string; afterSeq?: number; limit?: number }; output: RunEventDto[] };
  'runs.children': { input: { id?: string; runId?: string }; output: RunSummaryDto[] };
  'runs.steerCapability': { input: { botId: string }; output: { mode: string } };
  'runs.cancel': { input: { id?: string; runId?: string }; output: RunSummaryDto };
  'runs.updateQueued': { input: { id?: string; runId?: string; text: string }; output: RunSummaryDto };
  'runs.lockQueuedEdit': {
    input: { id?: string; runId?: string; locked: boolean };
    output: { runId: string; locked: boolean };
  };
  'runs.reorderQueued': { input: { botId: string; sessionId: string; runIds: string[] }; output: { runIds: string[] } };
  'runs.steerActive': {
    input: { botId: string; sessionId: string; text: string; attachmentIds?: string[] };
    output: { delivery: string; runId?: string; messageId?: string; reason?: string };
  };
  'runs.promoteQueuedToSteer': {
    input: { id?: string; runId?: string };
    output: { delivery: string; runId?: string; [key: string]: unknown };
  };

  // Attention & Inbox
  'attention.list': { input: Record<string, unknown>; output: AttentionItemDto[] };
  'attention.respond': {
    input: {
      attentionId: string;
      requestId: string;
      decision?: string;
      answer?: unknown;
      expectedVersion?: number;
      rememberForSession?: boolean;
      rememberRule?: boolean;
    };
    output: { id: string; version: number; [key: string]: unknown };
  };
  'inbox.snapshot': { input: { includeHandled?: boolean; origin?: Record<string, unknown> }; output: InboxSnapshotDto };
  'inbox.dismiss': {
    input: { itemId?: string; itemIds?: string[]; origin?: Record<string, unknown> };
    output: { dismissedIds: string[]; skippedIds: string[]; undoToken?: string };
  };
  'inbox.undismiss': {
    input: { itemId?: string; itemIds?: string[]; origin?: Record<string, unknown> };
    output: { restoredCount: number };
  };
  'inbox.batchAction': {
    input: {
      action: string;
      targets: Array<{ itemId: string; expectedVersion?: number; extra?: Record<string, unknown> }>;
      origin?: Record<string, unknown>;
    };
    output: { action: string; appliedCount: number; failedCount: number; undoToken?: string; results: unknown[] };
  };
  'inbox.markAllRead': {
    input: { origin?: Record<string, unknown> };
    output: { markedCount: number; undoToken?: string };
  };
  'inbox.undo': {
    input: { undoToken: string; origin?: Record<string, unknown> };
    output: { restoredCount: number; kind: string };
  };

  // Memory
  'memory.list': { input: { botId: string; includeRetired?: boolean }; output: MemoryItemDto[] };
  'memory.search': { input: { botId: string; query: string; limit?: number }; output: MemoryItemDto[] };
  'memory.budget': {
    input: { botId: string };
    output: { usedBytes: number; limitBytes: number; [key: string]: unknown };
  };
  'memory.save': { input: { botId: string; text: string; [key: string]: unknown }; output: MemoryItemDto };
  'memory.delete': {
    input: { botId: string; id?: string; memoryId?: string; expectedVersion?: number };
    output: { deleted: boolean };
  };
  'memory.candidates': { input: { botId?: string }; output: Array<Record<string, unknown>> };

  // Skills & MCP Tools
  'skills.list': { input: Record<string, unknown>; output: SkillSummaryDto[] };
  'skills.listSystem': { input: Record<string, unknown>; output: SkillSummaryDto[] };
  'skills.listForExecutor': {
    input: { executor: { kind: 'bot' | 'flow'; id: string } };
    output: { skills: SkillSummaryDto[]; [key: string]: unknown };
  };
  'skills.inspect': { input: { id?: string; skillId?: string }; output: SkillSummaryDto };
  'skills.listOptOuts': { input: { executor?: { kind: 'bot' | 'flow'; id: string } }; output: SkillOptOutDto[] };
  'skills.clearOptOuts': { input: { executor: { kind: 'bot' | 'flow'; id: string } }; output: OkResultDto };
  'skills.setEnabled': { input: { id?: string; skillId?: string; enabled: boolean }; output: SkillSummaryDto };
  'skills.bind': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; skillId: string; required?: boolean };
    output: OkResultDto;
  };
  'skills.unbind': { input: { executor: { kind: 'bot' | 'flow'; id: string }; skillId: string }; output: OkResultDto };
  'tools.list': { input: Record<string, unknown>; output: McpServerSummaryDto[] };
  'tools.listOptOuts': { input: { executor?: { kind: 'bot' | 'flow'; id: string } }; output: McpOptOutDto[] };
  'tools.clearOptOuts': { input: { executor: { kind: 'bot' | 'flow'; id: string } }; output: OkResultDto };
  'tools.setEnabled': { input: { id?: string; serverId?: string; enabled: boolean }; output: McpServerSummaryDto };
  'tools.bindServer': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; serverId: string };
    output: OkResultDto;
  };
  'tools.unbindServer': {
    input: { executor: { kind: 'bot' | 'flow'; id: string }; serverId: string };
    output: OkResultDto;
  };

  // Schedules, Models, Control Actions
  'schedules.list': {
    input: Record<string, unknown>;
    output: { rules: ScheduleSummaryDto[]; occurrences: Array<Record<string, unknown>> };
  };
  'models.list': {
    input: Record<string, unknown>;
    output: {
      connections: Array<Record<string, unknown>>;
      models: Array<Record<string, unknown>>;
      routes: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
  'models.readinessSummary': { input: Record<string, unknown>; output: OkResultDto };
  'controlActions.list': {
    input: { botId?: string; sessionId?: string; runId?: string };
    output: ControlActionSummaryDto[];
  };
  'controlActions.undo': {
    input: { actionId?: string; id?: string };
    output: { ok: true; alreadyUndone?: boolean; action: ControlActionSummaryDto };
  };
}

export type CoreHostActionName = keyof CoreHostActionSchemaMap;
export type HostActionInput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['input'];
export type HostActionOutput<K extends CoreHostActionName> = CoreHostActionSchemaMap[K]['output'];

export interface ActionContractCompletenessReport {
  readonly totalRemoteActions: number;
  readonly missingAclPolicies: readonly string[];
  readonly ok: boolean;
}

/**
 * Verifies that every allowlisted remote action in `REMOTE_ACTION_CONTRACTS`
 * has an explicit ACL policy entry registered on the host.
 */
export function verifyRemoteActionAclCompleteness(
  registeredAclActions: ReadonlySet<string> | readonly string[],
): ActionContractCompletenessReport {
  const aclSet = registeredAclActions instanceof Set ? registeredAclActions : new Set(registeredAclActions);
  const allRemoteActions = Object.keys(REMOTE_ACTION_CONTRACTS);
  const missingAclPolicies = allRemoteActions.filter((action) => !aclSet.has(action)).sort();
  return {
    totalRemoteActions: allRemoteActions.length,
    missingAclPolicies,
    ok: missingAclPolicies.length === 0,
  };
}
