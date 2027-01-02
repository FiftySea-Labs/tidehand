/**
 * Authoritative single-source-of-truth action contract registry for TideHand's
 * host/remote RPC boundary.
 *
 * Declares every remote-accessible action's access tier, read/write kind,
 * capability gate, single-flight coalescing eligibility, timeout override, and
 * compile-time input/output DTOs in one place. `allowlist.ts` derives all
 * compatibility sets, maps, and allowlist hashes directly from this registry.
 */

import { HOST_UPDATE_CAPABILITY } from './host-updates';
import { SESSIONS_HUB_CAPABILITY } from './sessions-overview';
import {
  ATTACHMENT_PREVIEW_CAPABILITY,
  MODEL_PICKER_PREFS_CAPABILITY,
  PROJECT_IMPORT_LIFECYCLE_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
} from './types';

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
  'memory.get': read(),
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
  'schedules.readiness': read({ coalescable: true }),
  'runs.list': read({ coalescable: true, timeoutMs: 12_000 }),
  'runs.get': read(),
  'runs.events': read(),
  'runs.listAllSteps': read(),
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
  'conversations.regenerateTitle': write({ timeoutMs: 20_000 }),
  'conversations.archive': write(),
  'conversations.restore': write(),
  'conversations.setFocused': write(),
  'conversations.send': write(),
  'conversations.retry': write(),
  'conversations.editAndResend': write(),
  'conversations.compact': write({ timeoutMs: 300_000 }),
  'conversations.setPlanMode': write(),
  'conversations.setModelOverride': write(),
  'conversations.fork': write(),
  'runs.cancel': write(),
  'runs.updateQueued': write(),
  'runs.resumePausedQueue': write(),
  'runs.queue.pause': write(),
  'runs.queue.resume': write(),
  'runs.queue.merge': write(),
  'runs.lockQueuedEdit': write(),
  'runs.reorderQueued': write(),
  'runs.steerActive': write(),
  'runs.promoteQueuedToSteer': write(),
  'runs.splitQueuedToNewSession': write(),
  'settings.sessionTitle.get': read(),
  'settings.sessionTitle.set': write(),
  'attention.respond': write(),
  'attention.cancelRequest': write(),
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
  'remote.transferInit': write({ timeoutMs: 60_000 }),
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
  'remote.workspaceReadImage': capRead('diff-v1'),
  'workspace.resolveFile': capRead(WORKSPACE_PREVIEW_CAPABILITY, { timeoutMs: 12_000 }),
  'workspace.previewFile': capRead(WORKSPACE_PREVIEW_CAPABILITY, { timeoutMs: 20_000 }),
  'workspace.listDir': capRead(WORKSPACE_PREVIEW_CAPABILITY, { timeoutMs: 12_000 }),
  'workspace.downloadInit': capRead(WORKSPACE_PREVIEW_CAPABILITY, { timeoutMs: 25_000 }),
  'projects.files.resolve': capRead(WORKSPACE_PREVIEW_CAPABILITY, { timeoutMs: 12_000 }),
  'dictation.transcribe': capWrite('voice-host-stt-v1', { timeoutMs: 60_000 }),
  'remote.pushRegister': capWrite('push-seal-v1'),
  'remote.pushUnregister': capWrite('push-seal-v1'),
  'remote.getPushPreferences': capRead('push-seal-v1'),
  'remote.setPushNotificationLevel': capWrite('push-seal-v1'),
  'remote.testPush': capWrite('push-seal-v1'),
  'remote.ackRelayMigration': capWrite('relay-migrate-v1'),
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

  // Projects (projects-v1)
  'projects.list': capRead('projects-v1', { coalescable: true, timeoutMs: 12_000 }),
  'projects.get': capRead('projects-v1'),
  'projects.create': capWrite('projects-v1'),
  'projects.update': capWrite('projects-v1'),
  'projects.archive': capWrite('projects-v1'),
  'projects.delete': capWrite('projects-v1'),
  'projects.linkEntity': capWrite('projects-v1'),
  'projects.unlinkEntity': capWrite('projects-v1'),
  'projects.automations.status': capRead('projects-v1'),
  'projects.automations.approve': capWrite('projects-v1'),
  'projects.memory.list': capRead('projects-v1'),
  'projects.memory.get': capRead('projects-v1'),
  'projects.memory.put': capWrite('projects-v1'),
  'projects.memory.delete': capWrite('projects-v1'),
  'projects.memory.proposals.list': capRead('projects-v1'),
  'projects.memory.proposals.apply': capWrite('projects-v1'),
  'projects.memory.proposals.reject': capWrite('projects-v1'),
  'projects.conversations.list': capRead('projects-v1', { timeoutMs: 12_000 }),
  'projects.conversations.forFile': capRead('projects-v1'),
  'projects.conversations.evaluateRollover': capRead('projects-v1'),
  'projects.conversations.evaluateNudge': capRead('projects-v1'),
  'projects.changes.list': capRead('projects-v1'),
  'projects.changes.get': capRead('projects-v1'),
  'projects.changes.undo': capWrite('projects-v1'),
  'projects.changes.reapply': capWrite('projects-v1'),
  'projects.changes.revertHunk': capWrite('projects-v1'),
  'projects.schedules.list': capRead('projects-v1'),
  'projects.templates.list': capRead('projects-v1'),
  'projects.templates.apply': capWrite('projects-v1'),
  'projects.templates.exportPack': capRead('projects-v1'),
  'projects.templates.importPack': capWrite('projects-v1'),
  'projects.templates.deletePack': capWrite('projects-v1'),
  'projects.files.classify': capRead('projects-v1'),
  'projects.files.listDir': capRead('projects-v1', { timeoutMs: 12_000 }),
  'projects.files.read': capRead('projects-v1', { timeoutMs: 15_000 }),
  'projects.files.pdfInfo': capRead('projects-v1', { timeoutMs: 25_000 }),
  'projects.files.downloadInit': capRead('projects-v1', { timeoutMs: 20_000 }),
  'projects.files.write': capWrite('projects-v1', { timeoutMs: 15_000 }),
  'projects.files.patchFrontmatter': capWrite('projects-v1', { timeoutMs: 12_000 }),
  'projects.files.thumb': capRead('projects-v1', { timeoutMs: 12_000 }),
  'projects.files.analyzeImage': capWrite('projects-v1', { timeoutMs: 120_000 }),
  'projects.files.transcribeAudio': capWrite('projects-v1', { timeoutMs: 300_000 }),
  'projects.files.createEntry': capWrite('projects-v1'),
  'projects.files.rename': capWrite('projects-v1'),
  'projects.files.trash': capWrite('projects-v1'),
  'projects.files.togglePin': capWrite('projects-v1'),
  'projects.files.commitUpload': capWrite('projects-v1'),
  'projects.config.exportBundle': capRead('projects-v1'),
  'projects.config.importBundle': capWrite('projects-v1'),

  // Projects Enhancements (projects-v2)
  'projects.search': capRead('projects-v2', { timeoutMs: 12_000 }),
  'projects.index.rebuild': capWrite('projects-v2', { timeoutMs: 20_000 }),
  'projects.watchStart': capRead('projects-v2'),
  'projects.watchStop': capRead('projects-v2'),
  'projects.files.updateFrontmatter': capWrite('projects-v2', { timeoutMs: 15_000 }),
  'projects.files.move': capWrite('projects-v2'),
  'projects.files.saveAsset': capWrite('projects-v2', { timeoutMs: 20_000 }),
  'projects.files.aiInlineEdit': capWrite('projects-v2', { timeoutMs: 120_000 }),
  'projects.files.aiInlineEditCancel': capWrite('projects-v2'),
  'projects.files.preview': capRead('projects-v2', { timeoutMs: 15_000 }),
  'projects.files.renderHtml': capRead('projects-v2', { timeoutMs: 15_000 }),
  'projects.files.backlinks': capRead('projects-v2'),
  'projects.files.propertiesSummary': capRead('projects-v2'),

  // Projects Remote Owner Creation & Scoped Sharing (projects-v3)
  'projects.inspectDirectory': capRead(PROJECT_IMPORT_LIFECYCLE_CAPABILITY, { timeoutMs: 12_000 }),
  'projects.hostDirs.list': capRead('projects-v3', { timeoutMs: 12_000 }),
  'projects.hostDirs.create': capWrite('projects-v3'),
  'projects.sharing.list': capRead('projects-v3'),
  'projects.sharing.update': capWrite('projects-v3'),

  // Projects Local File History & Writing Safety (projects-v4)
  'projects.files.history.list': capRead('projects-v4'),
  'projects.files.history.diff': capRead('projects-v4', { timeoutMs: 12_000 }),
  'projects.files.history.restore': capWrite('projects-v4', { timeoutMs: 15_000 }),

  // Projects Atomic Daily Append & Offline Sync (projects-v5)
  'projects.files.append': capWrite('projects-v5', { timeoutMs: 15_000 }),

  // Projects Long-Form Writing, Compile Export & Calendar/Timeline Views (projects-v6)
  'projects.files.wordCountSummary': capRead('projects-v6', { timeoutMs: 12_000 }),
  'projects.files.listTimeline': capRead('projects-v6', { timeoutMs: 12_000 }),
  'projects.files.compileExport': capWrite('projects-v6', { timeoutMs: 60_000 }),
  // Projects Scanned PDF & Gallery Batch OCR (projects-v7; projects-v6 reserved for writing/compile/calendar)
  'projects.files.ocrPdfPages': capWrite('projects-v7', { timeoutMs: 120_000 }),
  'projects.files.analyzeImagesBatch': capWrite('projects-v7', { timeoutMs: 120_000 }),

  // Projects Sidecar Normalized Coordinate PDF Highlights & Annotations (projects-v8)
  'projects.files.pdfAnnotations.list': capRead('projects-v8', { timeoutMs: 12_000 }),
  'projects.files.pdfAnnotations.upsert': capWrite('projects-v8', { timeoutMs: 12_000 }),
  'projects.files.pdfAnnotations.delete': capWrite('projects-v8', { timeoutMs: 12_000 }),

  // Projects In-Place .xlsx Cell & Formula Editing (projects-v9)
  'projects.spreadsheet.readSheet': capRead('projects-v9', { timeoutMs: 20_000 }),
  'projects.spreadsheet.readCell': capRead('projects-v9', { timeoutMs: 15_000 }),
  'projects.spreadsheet.editCell': capWrite('projects-v9', { timeoutMs: 25_000 }),

  'projects.reading.list': capRead('project-reading-handoff-v1'),
  'projects.reading.update': capWrite('project-reading-handoff-v1'),
  'projects.operations.status': capRead('project-write-receipts-v1'),
  'projects.operations.list': capRead('project-write-receipts-v1'),
  'projects.operations.undo': capWrite('project-write-receipts-v1'),
  'projects.snippets.list': capRead('project-snippets-v1'),
  'projects.snippets.save': capWrite('project-snippets-v1'),
  'projects.snippets.update': capWrite('project-snippets-v2'),
  'projects.snippets.delete': capWrite('project-snippets-v1'),
  // Projects Daily Journal Closure & Obsidian Knowledge Workbench (projects-v10)
  'projects.journal.openOrCreate': capWrite('projects-v10', { timeoutMs: 15_000 }),
  'projects.journal.neighbors': capRead('projects-v10', { timeoutMs: 12_000 }),
  'projects.journal.rolloverTasks': capWrite('projects-v10', { timeoutMs: 15_000 }),
  'projects.files.context': capRead('projects-v10', { timeoutMs: 15_000 }),
  'projects.files.linkMention': capWrite('projects-v10', { timeoutMs: 15_000 }),
  'projects.tasks.list': capRead('projects-v10', { timeoutMs: 15_000 }),
  'projects.tasks.toggle': capWrite('projects-v10', { timeoutMs: 15_000 }),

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
  'flows.builder.getState': capRead('unified-inbox-v1'),
  'flows.builder.send': capWrite('unified-inbox-v1', { timeoutMs: 120_000 }),
  'flows.builder.clear': capWrite('unified-inbox-v1'),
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
  'subagents.inspect': capRead('mobile-manage-v1'),
  'sessions.typingSignal': capWrite('mobile-manage-v1'),

  // Subagent Git Worktree diff, merge, and cleanup (subagent-worktree-v1)
  'subagents.diff': capRead('subagent-worktree-v1', { timeoutMs: 25_000 }),
  'subagents.mergeWorktree': capWrite('subagent-worktree-v1', { timeoutMs: 45_000 }),
  'subagents.cleanupWorktree': capWrite('subagent-worktree-v1', { timeoutMs: 25_000 }),

  // Global cross-entity search with M18 ACL filtering (search-v1)
  'search.global': capRead('search-v1', { coalescable: true }),

  // Read-only usage analytics & personal quota inspection (usage-v1)
  'usage.dashboard': capRead('usage-v1', { coalescable: true }),
  'usage.summary': capRead('usage-v1', { coalescable: true }),
  'usage.breakdown': capRead('usage-v1', { coalescable: true }),
  'usage.quotas': capRead('usage-v1', { coalescable: true, timeoutMs: 35_000 }),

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
  'skills.trustWorkspace': capWrite(WORKSPACE_SKILL_TRUST_CAPABILITY),
  'skills.suggestions.list': capRead('unified-inbox-v1', { coalescable: true }),
  'skills.suggestions.apply': capWrite('unified-inbox-v1'),
  'skills.suggestions.dismiss': capWrite('unified-inbox-v1'),
  'skills.suggestions.settings': capRead('unified-inbox-v1', { coalescable: true }),
  'skills.suggestions.saveSettings': capWrite('unified-inbox-v1'),
  'computer.listOptOuts': capRead('capabilities-manage-v1', { coalescable: true }),
  'grants.list': capRead('capabilities-manage-v1', { coalescable: true }),
  'channels.list': capRead('capabilities-manage-v1', { coalescable: true, timeoutMs: 12_000 }),
  'workspace.tree': capRead('capabilities-manage-v1', { coalescable: true }),

  // Unified composer @ mentions & per-conversation status/actions (composer-ux-v1)
  'composer.mentionCatalog': capRead('composer-ux-v1', { coalescable: true }),
  'conversations.setPinned': capWrite('composer-ux-v1'),
  'conversations.markRead': capWrite('composer-ux-v1'),
  'conversations.markUnread': capWrite('composer-ux-v1'),
  'groupChats.sessions.rename': capWrite('composer-ux-v1'),
  'groupChats.sessions.regenerateTitle': capWrite('composer-ux-v1', { timeoutMs: 20_000 }),
  'groupChats.sessions.setPinned': capWrite('composer-ux-v1'),
  'groupChats.sessions.markRead': capWrite('composer-ux-v1'),
  'groupChats.sessions.markUnread': capWrite('composer-ux-v1'),
  'groupChats.sessions.archive': capWrite('composer-ux-v1'),
  'groupChats.sessions.restore': capWrite('composer-ux-v1'),
  'groupChats.sessions.delete': capWrite('composer-ux-v1'),

  // Workspace Library aggregation, lightweight preview & cross-bot reuse (library-v1)
  'library.list': capRead('library-v1'),
  'library.get': capRead('library-v1'),
  'library.preview': capRead('library-v1'),
  'library.stageToTarget': capWrite('library-v1'),

  // On-demand lossy image previews for attachments & run artifacts (attachment-preview-v1)
  'remote.attachmentPreview': capRead(ATTACHMENT_PREVIEW_CAPABILITY, { coalescable: true }),

  // Proactive BOT check-ins, Quiet Hours, watchers, waits & feedback actions (proactive-v1)
  'proactive.getConfig': capRead('proactive-v1'),
  'proactive.saveConfig': capWrite('proactive-v1'),
  'proactive.bootstrapNow': capWrite('proactive-presence-v1'),
  'proactive.manageLoop': capWrite('proactive-presence-v1'),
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
  'memory.setVisibility': capWrite('memory-lifecycle-v1'),
  'memory.setPinned': capWrite('memory-lifecycle-v1'),
  'memory.setExpiry': capWrite('memory-lifecycle-v1'),
  'memory.restoreRetired': capWrite('memory-lifecycle-v1'),
  'memory.curationHistory': capRead('memory-lifecycle-v1'),
  'memory.curateNow': capWrite('memory-lifecycle-v1', { timeoutMs: 60_000 }),
  'memory.previewUndoCurationBatch': capRead('memory-lifecycle-v1'),
  'memory.undoCurationBatch': capWrite('memory-lifecycle-v1'),
  'memory.curationSettings': capRead('memory-lifecycle-v1'),
  'memory.saveCurationSettings': capWrite('memory-lifecycle-v1'),
  'memory.reviewSettings': capRead('memory-lifecycle-v1'),
  'memory.saveReviewSettings': capWrite('memory-lifecycle-v1'),

  // Opt-out automatic memory single-item dismiss, auto-update rollback & notice ack (memory-opt-out-v1)
  'memory.dismiss': capWrite('memory-opt-out-v1'),
  'memory.revertAutoUpdate': capWrite('memory-opt-out-v1'),
  'memory.ackAutoUpdate': capWrite('memory-opt-out-v1'),

  // Schedule auto-archiving & manual archive/unarchive (schedule-archive-v1)
  'schedules.archive': capWrite('schedule-archive-v1'),
  'schedules.unarchive': capWrite('schedule-archive-v1'),

  // Unified Inbox expansion & flat batch processing (unified-inbox-v1)
  'inbox.snapshot': capRead('unified-inbox-v1', { coalescable: true, timeoutMs: 12_000 }),
  'inbox.dismiss': capWrite('unified-inbox-v1'),
  'inbox.undismiss': capWrite('unified-inbox-v1'),
  'inbox.batchAction': capWrite('unified-inbox-v1', { timeoutMs: 30_000 }),
  'inbox.markAllRead': capWrite('unified-inbox-v1'),
  'inbox.undo': capWrite('unified-inbox-v1'),

  // Unified Sessions Hub aggregation across 1:1 BOTs, Group Chats & Projects (sessions-hub-v1)
  'sessions.overview': capRead(SESSIONS_HUB_CAPABILITY, { coalescable: true, timeoutMs: 12_000 }),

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

  // Owner-only synced model picker favorites & recents (model-picker-prefs-v1)
  'models.toggleFavorite': capWrite(MODEL_PICKER_PREFS_CAPABILITY),
  'models.recordRecent': capWrite(MODEL_PICKER_PREFS_CAPABILITY),

  // Owner-only remote host app update control (host-update-v1)
  'hostUpdates.getState': capRead(HOST_UPDATE_CAPABILITY, { coalescable: true }),
  'hostUpdates.check': capWrite(HOST_UPDATE_CAPABILITY, { timeoutMs: 95_000 }),
  'hostUpdates.download': capWrite(HOST_UPDATE_CAPABILITY, { timeoutMs: 30_000 }),
  'hostUpdates.pauseDownload': capWrite(HOST_UPDATE_CAPABILITY),
  'hostUpdates.resumeDownload': capWrite(HOST_UPDATE_CAPABILITY, { timeoutMs: 30_000 }),
  'hostUpdates.install': capWrite(HOST_UPDATE_CAPABILITY, { timeoutMs: 30_000 }),
  'hostUpdates.cancelPendingRestart': capWrite(HOST_UPDATE_CAPABILITY),
} as const satisfies Record<string, RemoteContractEntrySpec>;

export const SKILL_OWNER_RPC_ACTIONS = [
  'skills.list',
  'skills.listSystem',
  'skills.listForExecutor',
  'skills.inspect',
  'skills.listOptOuts',
  'skills.clearOptOuts',
  'skills.bind',
  'skills.unbind',
  'skills.setEnabled',
  'skills.trustWorkspace',
  'skills.suggestions.list',
  'skills.suggestions.apply',
  'skills.suggestions.dismiss',
  'skills.suggestions.settings',
  'skills.suggestions.saveSettings',
] as const;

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
  'remote.setAllowPrivilegeElevation',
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

export * from './core-host-action-contracts';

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
