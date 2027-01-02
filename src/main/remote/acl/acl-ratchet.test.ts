import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_ACTION_CONTRACTS, type RemoteMessage, type UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Data, HostResponse, Run } from '../../../shared/host';
import { openWorkspace } from '../../storage/sqlite';
import { createRemoteEventBus } from '../event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../gateway';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  OWNER_PRINCIPAL_ID,
  REGISTERED_RPC_RESULT_FILTER_ACTIONS,
  RPC_ACL_POLICIES,
} from '../acl';

/**
 * Non-owner write actions that create or trigger runs or invoke LLM calls.
 * Every action listed here MUST enforce principal quota and forward authoritative `origin`.
 */
const QUOTA_GATED_RUN_OR_LLM_ACTIONS = new Set<string>([
  'conversations.send',
  'conversations.retry',
  'conversations.editAndResend',
  'conversations.compact',
  'conversations.regenerateTitle',
  'conversations.askSideQuestion',
  'runs.steerActive',
  'runs.splitQueuedToNewSession',
  'followUps.respond',
  'flows.start',
  'flows.rerun',
  'flows.handoffToBot',
  'flows.builder.send',
  'flows.retrospective.trigger',
  'flows.retrospective.handoffToBot',
  'schedules.runNow',
  'remote.switchOfferRespond',
  'groupChats.send',
  'groupChats.retry',
  'groupChats.sessions.regenerateTitle',
  'memory.curateNow',
  'inbox.batchAction',
  'projects.files.commitUpload',
  'projects.files.analyzeImage',
  'projects.files.ocrPdfPages',
  'projects.files.analyzeImagesBatch',
  'projects.files.transcribeAudio',
  'projects.files.aiInlineEdit',
]);

/**
 * Audited non-owner write actions that do NOT trigger new runs or LLM generation.
 * Adding any new non-owner write action to `RPC_ACL_POLICIES` without updating
 * one of these two sets fails the ratchet until its quota & origin boundaries are verified.
 */
const NON_LLM_WRITE_ACTIONS = new Set<string>([
  'conversations.create',
  'conversations.rename',
  'conversations.archive',
  'conversations.restore',
  'conversations.setFocused',
  'conversations.setPlanMode',
  'conversations.setModelOverride',
  'conversations.fork',
  'conversations.delete',
  'conversations.deleteMessage',
  'conversations.setPinned',
  'conversations.markRead',
  'conversations.markUnread',
  'conversations.rewindCommit',
  'runs.cancel',
  'runs.updateQueued',
  'runs.resumePausedQueue',
  'runs.queue.pause',
  'runs.queue.resume',
  'runs.queue.merge',
  'runs.lockQueuedEdit',
  'runs.reorderQueued',
  'runs.promoteQueuedToSteer',
  'attention.respond',
  'attention.cancelRequest',
  'mcpApps.recordA2uiAction',
  'followUps.ignore',
  'followUps.close',
  'schedules.setEnabled',
  'schedules.archive',
  'schedules.unarchive',
  'remote.transferInit',
  'remote.transferCommit',
  'remote.transferCancel',
  'remote.botSelectModel',
  'remote.botCreate',
  'remote.botUpdate',
  'remote.botArchive',
  'remote.botRestore',
  'avatars.upload',
  'turnChanges.applyAction',
  'dictation.transcribe',
  'remote.pushRegister',
  'remote.pushUnregister',
  'remote.ackRelayMigration',
  'sidebarPrefs.togglePin',
  'sidebarPrefs.setSortMode',
  'sidebarPrefs.reorder',
  'groupChats.sessions.create',
  'groupChats.sessions.rename',
  'groupChats.sessions.setPinned',
  'groupChats.sessions.markRead',
  'groupChats.sessions.markUnread',
  'groupChats.sessions.archive',
  'groupChats.sessions.restore',
  'groupChats.sessions.delete',
  'groupChats.cancelRound',
  'groupChats.cancelMemberRun',
  'botTasks.cancel',
  'memory.save',
  'memory.delete',
  'memory.setTier',
  'memory.setPinned',
  'memory.setExpiry',
  'memory.restoreRetired',
  'memory.dismiss',
  'memory.revertAutoUpdate',
  'memory.ackAutoUpdate',
  'memory.undoCurationBatch',
  'memory.saveCurationSettings',
  'library.stageToTarget',
  'inbox.dismiss',
  'inbox.undismiss',
  'inbox.markAllRead',
  'inbox.undo',
  'projects.files.write',
  'projects.files.append',
  'projects.files.compileExport',
  'projects.files.patchFrontmatter',
  'projects.operations.undo',
  'projects.snippets.save',
  'projects.snippets.delete',
  'projects.snippets.update',
  'projects.reading.update',
  'projects.files.createEntry',
  'projects.files.rename',
  'projects.files.move',
  'projects.files.trash',
  'projects.changes.undo',
  'projects.changes.reapply',
  'projects.changes.revertHunk',
  'projects.files.updateFrontmatter',
  'projects.files.saveAsset',
  'projects.files.aiInlineEditCancel',
  'projects.files.history.restore',
  'projects.files.pdfAnnotations.upsert',
  'projects.files.pdfAnnotations.delete',
  'projects.spreadsheet.editCell',
  'projects.journal.openOrCreate',
  'projects.journal.rolloverTasks',
  'projects.files.linkMention',
  'projects.tasks.toggle',
  'flowGroups.create',
  'flowGroups.assign',
  'groupChats.save',
  'groupChats.updateMembers',
  'groupChats.archive',
  'groupChats.restore',
  'groupChats.delete',
  'groupChats.createFromBot',
  'projects.update',
  'projects.archive',
  'projects.linkEntity',
  'projects.unlinkEntity',
  'projects.automations.approve',
  'projects.memory.put',
  'projects.memory.delete',
  'projects.memory.proposals.apply',
  'projects.memory.proposals.reject',
  'projects.files.togglePin',
  'projects.index.rebuild',
  'flows.setPaused',
  'flows.saveLayout',
  'flows.applyOps',
  'flows.rollbackVersion',
  'flows.retrospective.apply',
  'flows.retrospective.rollback',
  'flows.retrospective.dismiss',
  'flows.retrospective.undo',
  'flows.builder.clear',
  'flows.importFile',
  'remote.flowSave',
  'remote.flowArchive',
  'remote.flowRestore',
  'remote.flowDelete',
  'remote.scheduleSave',
  'remote.scheduleDelete',
  'hostUpdates.check',
  'hostUpdates.download',
  'hostUpdates.pauseDownload',
  'hostUpdates.resumeDownload',
  'hostUpdates.install',
  'hostUpdates.cancelPendingRestart',
]);

/**
 * Non-owner-accessible read actions whose results MUST pass through an explicit
 * entry in `RPC_RESULT_FILTERS` (`result-filters.ts`) to strip unauthorized rows/fields.
 */
const RESULT_FILTERED_READ_ACTIONS = new Set<string>([
  'bots.list',
  'bots.get',
  'projects.list',
  'projects.get',
  'projects.automations.status',
  'projects.memory.list',
  'projects.memory.get',
  'projects.memory.proposals.list',
  'projects.conversations.list',
  'projects.conversations.forFile',
  'projects.changes.list',
  'projects.changes.get',
  'projects.schedules.list',
  'projects.search',
  'botGroups.list',
  'flowGroups.list',
  'groupChats.list',
  'groupChats.get',
  'groupChats.sessions.list',
  'groupChats.messages.page',
  'groupChats.rounds.get',
  'conversations.list',
  'conversations.page',
  'conversations.openBot',
  'conversations.exportMarkdown',
  'conversations.search',
  'conversations.context',
  'conversations.deletePreview',
  'conversations.rewindPreview',
  'flows.list',
  'grants.list',
  'schedules.list',
  'runs.list',
  'runs.get',
  'runs.events',
  'runs.listAllSteps',
  'runs.children',
  'attention.list',
  'followUps.list',
  'botTasks.list',
  'attachments.list',
  'turnChanges.list',
  'turnChanges.get',
  'controlActions.list',
  'inbox.snapshot',
  'sessions.overview',
  'models.list',
  'usage.summary',
  'usage.breakdown',
  'memory.list',
  'memory.search',
  'skills.listForExecutor',
  'settings.getOverview',
]);

/**
 * Non-owner-accessible read actions whose scoping is enforced inside the remote gateway
 * handler itself (returning per-principal filtered projections or host summaries).
 */
const GATEWAY_SCOPED_READ_ACTIONS = new Set<string>([
  'remote.hostSummary',
  'remote.syncSnapshot',
  'search.global',
  'library.list',
  'library.get',
  'library.preview',
  'remote.transferPullChunk',
  'composer.mentionCatalog',
  'usage.quotas',
]);

/**
 * Non-owner-accessible read actions strictly gated by a single-resource or capability
 * policy evaluator (`bot_read`, `session`, `flow_read`, `run_read`, `memory_read`,
 * `workspace_bot_read`, `custom`) returning data exclusively within that authorized resource.
 */
const POLICY_GATED_SCOPED_READ_ACTIONS = new Set<string>([
  'memory.get',
  'memory.budget',
  'memory.curationHistory',
  'memory.previewUndoCurationBatch',
  'memory.curationSettings',
  'flows.get',
  'flows.history',
  'flows.version',
  'flows.exportMarkdown',
  'flows.templates',
  'flows.retrospective.list',
  'flows.builder.getState',
  'flows.exportFile',
  'schedules.occurrences',
  'schedules.preview',
  'schedules.readiness',
  'groupChats.deletePreview',
  'hostUpdates.getState',
  'runs.steerCapability',
  'artifacts.list',
  'attention.getFullPayload',
  'workspace.listFiles',
  'workspace.tree',
  'workspace.resolveFile',
  'workspace.previewFile',
  'workspace.listDir',
  'workspace.downloadInit',
  'remote.workspaceReadFile',
  'remote.workspaceReadImage',
  'remote.attachmentPreview',
  'projects.files.classify',
  'projects.files.listDir',
  'projects.files.resolve',
  'projects.operations.status',
  'projects.operations.list',
  'projects.snippets.list',
  'projects.reading.list',
  'projects.files.read',
  'projects.files.pdfInfo',
  'projects.files.downloadInit',
  'projects.files.thumb',
  'projects.files.preview',
  'projects.files.renderHtml',
  'projects.files.backlinks',
  'projects.files.propertiesSummary',
  'projects.files.history.list',
  'projects.files.history.diff',
  'projects.files.wordCountSummary',
  'projects.files.listTimeline',
  'projects.files.pdfAnnotations.list',
  'projects.spreadsheet.readSheet',
  'projects.spreadsheet.readCell',
  'projects.journal.neighbors',
  'projects.files.context',
  'projects.tasks.list',
  'projects.watchStart',
  'projects.watchStop',
]);

/**
 * Non-owner-accessible read actions returning static/per-principal UI metadata with no
 * cross-principal secrets or host-private state.
 */
const SAFE_PUBLIC_METADATA_READ_ACTIONS = new Set<string>([
  'appearance.get',
  'avatars.get',
  'sidebarPrefs.get',
  'models.readinessSummary',
  'onboarding.probe',
  'onboarding.templates',
  'projects.templates.list',
  'projects.conversations.evaluateRollover',
  'projects.conversations.evaluateNudge',
]);

function createRatchetEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acl-ratchet-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  let overQuota = false;

  const enforcer = createRemoteAclEnforcer({
    store,
    aclStore,
    readUsage: () => ({ dailyTokens: overQuota ? 50_000 : 10, monthlyUsd: 0 }),
  });

  store.put('bots', {
    id: 'bot-1',
    name: 'Main BOT',
    summary: 'Public helper',
    role: 'Owner private role',
    archived: false,
  });
  store.put('flows', { id: 'flow-1', name: 'Release Flow', archived: false });
  store.put('bot_sessions', {
    id: 'sess-shared',
    botId: 'bot-1',
    title: 'Shared Session',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'shared',
  });
  store.put('group_chats', {
    id: 'gc-1',
    name: 'Shared Group',
    memberBotIds: ['bot-1'],
    leadBotId: 'bot-1',
    archived: false,
  });
  store.put('group_sessions', {
    id: 'gs-shared',
    groupChatId: 'gc-1',
    title: 'Group Thread',
    ownerPrincipalId: OWNER_PRINCIPAL_ID,
    visibility: 'shared',
  });
  store.put('projects', {
    id: 'prj-1',
    version: 1,
    name: 'Shared Project',
    rootPath: dir,
    extraReadPaths: [],
    leadBotId: 'bot-prj',
    memberBotIds: ['bot-prj'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  });

  const member = aclStore.savePrincipal({
    displayName: 'Collaborator',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
    flows: { defaultMode: 'none', grants: { 'flow-1': 'run' }, canToggleSchedules: true },
    projects: { defaultMode: 'none', grants: { 'prj-1': 'collaborate' } },
    capabilities: {
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: false,
      canSelectBotModel: true,
      memoryAccess: 'full',
      attachmentUpload: true,
      artifactDownload: true,
      entityManagement: { flows: true },
    },
    quota: { dailyTokenLimit: 1_000 },
  });

  const restrictedMember = aclStore.savePrincipal({
    displayName: 'Restricted Collaborator',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
    flows: { defaultMode: 'none', grants: { 'flow-1': 'run' }, canToggleSchedules: false },
    capabilities: {
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: false,
      canSelectBotModel: false,
      memoryAccess: 'none',
    },
    quota: { dailyTokenLimit: 1_000 },
  });

  store.put('bot_sessions', {
    id: 'sess-member',
    botId: 'bot-1',
    title: 'Member Session',
    ownerPrincipalId: member.id,
    visibility: 'private',
  });
  store.put('group_sessions', {
    id: 'gs-member',
    groupChatId: 'gc-1',
    title: 'Member Group Thread',
    ownerPrincipalId: member.id,
    visibility: 'private',
  });
  store.put('messages', {
    id: 'm1',
    botId: 'bot-1',
    sessionId: 'sess-shared',
    seq: 1,
    role: 'user',
    text: 'Member message',
    runId: 'run-member-bot',
    createdAt: 1003,
  });

  const ownerQueuedRun: Run = {
    id: 'run-owner-queued',
    status: 'queued',
    lastSeq: 0,
    createdAt: 1000,
    text: '',
    request: {
      requestId: 'req-owner-queued',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-shared' },
      input: { text: 'Owner queued prompt' },
      origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
    },
  };
  const ownerRunningRun: Run = {
    id: 'run-owner-running',
    status: 'running',
    lastSeq: 1,
    createdAt: 1001,
    text: '',
    request: {
      requestId: 'req-owner-running',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-shared' },
      input: { text: 'Owner running prompt' },
      origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
    },
  };
  const memberQueuedRun: Run = {
    id: 'run-member-queued',
    status: 'queued',
    lastSeq: 0,
    createdAt: 1002,
    text: '',
    request: {
      requestId: 'req-member-queued',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-shared' },
      input: { text: 'Member queued prompt' },
      origin: { kind: 'remote_mobile', principalId: member.id },
    },
  };
  const memberBotRun: Run = {
    id: 'run-member-bot',
    status: 'failed',
    lastSeq: 2,
    createdAt: 1003,
    text: '',
    request: {
      requestId: 'req-member-bot',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-shared' },
      origin: { kind: 'remote_mobile', principalId: member.id },
    },
  };
  const memberGroupRun: Run = {
    id: 'run-member-group',
    status: 'failed',
    lastSeq: 2,
    createdAt: 1004,
    text: '',
    request: {
      requestId: 'req-member-group',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { groupChatId: 'gc-1', groupSessionId: 'gs-shared' },
      origin: { kind: 'remote_mobile', principalId: member.id },
    },
  };
  const flowRun: Run = {
    id: 'run-flow-1',
    status: 'failed',
    lastSeq: 2,
    createdAt: 1005,
    text: '',
    request: {
      requestId: 'req-flow-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-1' },
      target: {},
      origin: { kind: 'remote_mobile', principalId: member.id },
    },
  };
  store.put('runs', ownerQueuedRun);
  store.put('runs', ownerRunningRun);
  store.put('runs', memberQueuedRun);
  store.put('runs', memberBotRun);
  store.put('runs', memberGroupRun);
  store.put('runs', flowRun);

  store.put('follow_ups', {
    id: 'fu-1',
    botId: 'bot-1',
    sessionId: 'sess-shared',
    title: 'Check status',
    status: 'awaiting',
    version: 1,
    updatedAt: 1000,
  });
  store.put('schedules', {
    id: 'sch-1',
    name: 'Flow schedule',
    mode: 'flow',
    targetId: 'flow-1',
    enabled: true,
    deleted: false,
    version: 1,
  });

  store.put('remote_devices', {
    id: 'dev-member',
    deviceId: 'dev-member',
    name: 'Member Phone',
    principalId: member.id,
    revoked: false,
    disabled: false,
  });
  store.put('remote_devices', {
    id: 'dev-restricted',
    deviceId: 'dev-restricted',
    name: 'Restricted Phone',
    principalId: restrictedMember.id,
    revoked: false,
    disabled: false,
  });

  return {
    store,
    aclStore,
    enforcer,
    member,
    restrictedMember,
    ownerQueuedRun,
    ownerRunningRun,
    memberQueuedRun,
    memberBotRun,
    memberGroupRun,
    flowRun,
    setOverQuota: (next: boolean) => {
      overQuota = next;
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('ACL ratchet: every non-owner write action is classified and all run/LLM triggers enforce quota', () => {
  const env = createRatchetEnv();
  try {
    const nonOwnerWriteActions = Object.entries(REMOTE_ACTION_CONTRACTS)
      .filter(([action, spec]) => spec.kind === 'write' && RPC_ACL_POLICIES[action]?.kind !== 'owner_only')
      .map(([action]) => action);

    const unclassified = nonOwnerWriteActions.filter(
      (action) => !QUOTA_GATED_RUN_OR_LLM_ACTIONS.has(action) && !NON_LLM_WRITE_ACTIONS.has(action),
    );
    assert.deepEqual(
      unclassified,
      [],
      `Unclassified non-owner write actions require quota/origin audit: ${unclassified.join(', ')}`,
    );

    const overlap = [...QUOTA_GATED_RUN_OR_LLM_ACTIONS].filter((action) => NON_LLM_WRITE_ACTIONS.has(action));
    assert.deepEqual(overlap, [], `Actions cannot be in both quota and non-LLM sets: ${overlap.join(', ')}`);

    const stale = [...QUOTA_GATED_RUN_OR_LLM_ACTIONS, ...NON_LLM_WRITE_ACTIONS].filter(
      (action) => !nonOwnerWriteActions.includes(action),
    );
    assert.deepEqual(stale, [], `Stale actions in ratchet classification: ${stale.join(', ')}`);

    const sampleInputs: Record<string, Data> = {
      'conversations.send': { botId: 'bot-1', sessionId: 'sess-shared', text: 'hello' },
      'conversations.retry': { botId: 'bot-1', runId: env.memberBotRun.id },
      'conversations.editAndResend': { botId: 'bot-1', sessionId: 'sess-shared', messageId: 'm1', text: 'edited' },
      'conversations.compact': { botId: 'bot-1', sessionId: 'sess-member' },
      'conversations.regenerateTitle': { botId: 'bot-1', sessionId: 'sess-member' },
      'conversations.askSideQuestion': { botId: 'bot-1', sessionId: 'sess-shared', text: 'quick question' },
      'runs.steerActive': { botId: 'bot-1', sessionId: 'sess-shared', text: 'pivot' },
      'runs.splitQueuedToNewSession': { runId: env.memberQueuedRun.id },
      'followUps.respond': { id: 'fu-1', botId: 'bot-1', requestId: 'req-fu', text: 'reply' },
      'flows.start': { flowId: 'flow-1' },
      'flows.rerun': { runId: env.flowRun.id },
      'flows.handoffToBot': { runId: env.flowRun.id, botId: 'bot-1', sessionId: 'sess-shared' },
      'flows.builder.send': { flowId: 'flow-1', text: 'add step' },
      'flows.retrospective.trigger': { flowId: 'flow-1' },
      'flows.retrospective.handoffToBot': { flowId: 'flow-1', botId: 'bot-1' },
      'schedules.runNow': { scheduleId: 'sch-1', requestId: 'req-sch' },
      'remote.switchOfferRespond': { runId: env.memberBotRun.id, accept: true },
      'groupChats.send': { groupChatId: 'gc-1', groupSessionId: 'gs-shared', text: 'hi group' },
      'groupChats.retry': { runId: env.memberGroupRun.id },
      'groupChats.sessions.regenerateTitle': { groupChatId: 'gc-1', groupSessionId: 'gs-member' },
      'memory.curateNow': { botId: 'bot-1' },
      'inbox.batchAction': { action: 'retry_run', targets: [{ itemId: 'failed_bot_turn:sess-shared' }] },
      'projects.files.commitUpload': { projectId: 'prj-1', transferId: 'tr-1', autoTriggerLeadBot: true },
      'projects.files.analyzeImage': { projectId: 'prj-1', relPath: 'chart.png' },
      'projects.files.ocrPdfPages': { projectId: 'prj-1', relPath: 'scan.pdf', pages: [1] },
      'projects.files.analyzeImagesBatch': { projectId: 'prj-1', relPaths: ['board-1.jpg'] },
      'projects.files.transcribeAudio': { projectId: 'prj-1', relPath: 'call.wav' },
      'projects.files.aiInlineEdit': {
        projectId: 'prj-1',
        relPath: 'note.md',
        selectionText: 'hello',
        instruction: 'polish',
      },
    };

    // Under quota -> all 16 actions are allowed for our authorized collaborator.
    env.setOverQuota(false);
    for (const action of QUOTA_GATED_RUN_OR_LLM_ACTIONS) {
      const input = sampleInputs[action];
      assert.ok(input, `Missing sample input for quota-gated action ${action}`);
      const decision = env.enforcer.authorizeRpc(env.member, action, input);
      assert.equal(
        decision.allowed,
        true,
        `Expected ${action} to be allowed under quota, got ${JSON.stringify(decision)}`,
      );
    }

    // Over quota -> EVERY single action MUST be rejected with QUOTA_EXCEEDED.
    env.setOverQuota(true);
    for (const action of QUOTA_GATED_RUN_OR_LLM_ACTIONS) {
      const decision = env.enforcer.authorizeRpc(env.member, action, sampleInputs[action]!);
      assert.equal(decision.allowed, false, `Expected ${action} to be blocked when over quota`);
      assert.equal(decision.code, 'QUOTA_EXCEEDED', `Expected QUOTA_EXCEEDED for ${action}, got ${decision.code}`);
    }
  } finally {
    env.cleanup();
  }
});

test('ACL ratchet: single-run mutations block cross-principal queued and running runs, previews redact owner memory IDs, and gateway forwards authoritative origin + delta-sync auto-subscribe', async () => {
  const env = createRatchetEnv();
  try {
    // 1. Cross-principal single-run mutations MUST be blocked even inside a shared session.
    const singleRunWriteActions = [
      'runs.cancel',
      'runs.updateQueued',
      'runs.resumePausedQueue',
      'runs.lockQueuedEdit',
      'runs.promoteQueuedToSteer',
    ];
    for (const action of singleRunWriteActions) {
      const queuedDecision = env.enforcer.authorizeRpc(env.member, action, {
        runId: env.ownerQueuedRun.id,
        text: 'hijack',
        locked: true,
      });
      assert.equal(queuedDecision.allowed, false, `${action} must deny non-owner targeting owner queued run`);
      assert.equal(queuedDecision.code, 'ACL_FORBIDDEN');
      assert.equal(queuedDecision.details?.reason, 'CROSS_PRINCIPAL_QUEUED_RUN');

      const runningDecision = env.enforcer.authorizeRpc(env.member, action, {
        runId: env.ownerRunningRun.id,
        text: 'hijack',
        locked: true,
      });
      assert.equal(runningDecision.allowed, false, `${action} must deny non-owner targeting owner running run`);
      assert.equal(runningDecision.code, 'ACL_FORBIDDEN');
      assert.equal(runningDecision.details?.reason, 'CROSS_PRINCIPAL_RUN');

      // Same principal's own queued run remains allowed.
      const ownDecision = env.enforcer.authorizeRpc(env.member, action, {
        runId: env.memberQueuedRun.id,
        text: 'own update',
        locked: true,
      });
      assert.equal(ownDecision.allowed, true, `${action} should allow principal on own queued run`);
    }

    const reorderCross = env.enforcer.authorizeRpc(env.member, 'runs.reorderQueued', {
      botId: 'bot-1',
      sessionId: 'sess-shared',
      runIds: [env.ownerQueuedRun.id],
    });
    assert.equal(reorderCross.allowed, false);
    assert.equal(reorderCross.code, 'ACL_FORBIDDEN');
    assert.equal(reorderCross.details?.reason, 'CROSS_PRINCIPAL_QUEUED_RUN');

    // 2. Non-owner proactive_feedback & dismiss_proactive are strictly blocked.
    const dismissProactive = env.enforcer.authorizeRpc(env.member, 'inbox.batchAction', {
      action: 'dismiss_proactive',
      targets: [{ itemId: 'proactive_feedback:msg-1' }],
    });
    assert.equal(dismissProactive.allowed, false);
    assert.equal(dismissProactive.code, 'ACL_FORBIDDEN');

    const snapshotWithProactive: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 2,
      generatedAt: Date.now(),
      items: [
        {
          id: 'proactive_feedback:msg-1',
          kind: 'proactive_feedback',
          group: 'suggest',
          ref: 'msg-1',
          createdAt: 1,
          updatedAt: 1,
          fingerprint: 'pf-1',
          availability: 'all',
          blocking: false,
          batchActions: ['dismiss_proactive'],
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-shared' },
          title: 'Owner briefing feedback',
          summary: 'Private proactive briefing',
          payload: { botId: 'bot-1', sessionId: 'sess-shared', messageId: 'msg-1', blockId: 'b-1' },
        },
      ],
      unreadConversations: [],
      resolved: [
        {
          id: 'proactive_feedback:msg-0',
          kind: 'proactive_feedback',
          ref: 'msg-0',
          status: 'dismissed',
          title: 'Old briefing',
          entity: { kind: 'bot', id: 'bot-1', name: 'Main BOT', sessionId: 'sess-shared' },
          resolvedAt: 1,
          restorable: false,
        },
      ],
      counts: { decide: 0, fix: 0, suggest: 1, actionable: 0, totalPending: 1, unread: 0 },
    };
    const filteredSnapshot = env.enforcer.filterRpcResult(
      env.member,
      'inbox.snapshot',
      {},
      snapshotWithProactive,
    ) as UnifiedInboxSnapshot;
    assert.deepEqual(filteredSnapshot.items, []);
    assert.deepEqual(filteredSnapshot.resolved, []);

    // 3. Gateway forwards authoritative origin (never client-spoofed owner) on write & preview actions,
    //    redacts preview memory IDs for non-owners, and auto-subscribes delta-sync-v1 on all 6 added actions.
    const forwardedCalls: Array<{ action: string; input: Data }> = [];
    const emitted: RemoteMessage[] = [];
    const eventBus = createRemoteEventBus({ store: env.store, aclStore: env.aclStore });
    const allCaps = new Set<string>([
      'diff-v1',
      'delta-sync-v1',
      'group-chat-v1',
      'unified-inbox-v1',
      'mobile-manage-v1',
      'memory-lifecycle-v1',
    ]);
    eventBus.registerSink('dev-member', (msg) => emitted.push(msg), 'lan', allCaps);
    eventBus.registerSink('dev-restricted', (msg) => emitted.push(msg), 'lan', allCaps);

    const gateway = createRemoteGateway({
      store: env.store,
      aclStore: env.aclStore,
      eventBus,
      hostVersion: '0.2.0',
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Host' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
        forwardedCalls.push({ action, input });
        if (action === 'conversations.rewindPreview') {
          return {
            ok: true,
            value: {
              botId: 'bot-1',
              sessionId: 'sess-shared',
              affectedMemoryIds: ['mem-owner-1'],
              affectedCandidateIds: ['cand-owner-1'],
            },
          };
        }
        if (action === 'conversations.deletePreview') {
          return {
            ok: true,
            value: {
              sessionId: 'sess-shared',
              memoryIds: ['mem-owner-1'],
              scheduleIds: ['sch-1'],
            },
          };
        }
        if (action === 'runs.steerActive') return { ok: true, value: { delivery: 'queued', runId: 'run-auto-steer' } };
        if (action === 'followUps.respond') return { ok: true, value: { runId: 'run-auto-followup' } };
        if (action === 'groupChats.retry') return { ok: true, value: { runId: 'run-auto-group-retry' } };
        if (action === 'schedules.runNow') return { ok: true, value: { id: 'run-auto-sched', status: 'queued' } };
        if (action === 'runs.respondSwitchOffer')
          return { ok: true, value: { id: 'run-auto-switch', status: 'queued' } };
        if (action === 'inbox.batchAction') {
          return {
            ok: true,
            value: {
              action: 'retry_run',
              appliedCount: 2,
              failedCount: 0,
              retryRunIds: ['run-auto-inbox-1'],
              results: [
                { itemId: 'i1', ok: true, status: 'applied', runId: 'run-auto-inbox-1' },
                { itemId: 'i2', ok: true, status: 'applied', runId: 'run-auto-inbox-2' },
              ],
            },
          };
        }
        return { ok: true, value: { runId: 'run-generic' } };
      },
    });

    const restrictedDevice: RemoteDeviceContext = {
      deviceId: 'dev-restricted',
      deviceName: 'Restricted Phone',
      platform: 'ios',
      principalId: env.restrictedMember.id,
      clientKind: 'mobile',
      transportMode: 'lan',
      capabilities: allCaps,
    };
    const memberDevice: RemoteDeviceContext = {
      deviceId: 'dev-member',
      deviceName: 'Member Phone',
      platform: 'ios',
      principalId: env.member.id,
      clientKind: 'mobile',
      transportMode: 'lan',
      capabilities: allCaps,
    };

    // Preview redaction + authoritative origin forwarding on conversations.rewindPreview & conversations.deletePreview.
    const rewindRes = await gateway.dispatchInvoke(restrictedDevice, 'conversations.rewindPreview', {
      botId: 'bot-1',
      sessionId: 'sess-shared',
      targetMessageId: 'm1',
      origin: { principalId: OWNER_PRINCIPAL_ID },
    });
    assert.equal(rewindRes.ok, true);
    if (rewindRes.ok) {
      const val = rewindRes.value as { affectedMemoryIds: string[]; affectedCandidateIds: string[] };
      assert.deepEqual(val.affectedMemoryIds, []);
      assert.deepEqual(val.affectedCandidateIds, []);
    }
    const lastRewindCall = forwardedCalls.find((c) => c.action === 'conversations.rewindPreview');
    assert.equal(
      (lastRewindCall?.input.origin as Data | undefined)?.principalId,
      env.restrictedMember.id,
      'conversations.rewindPreview must forward authoritative origin',
    );

    const delPreviewRes = await gateway.dispatchInvoke(restrictedDevice, 'conversations.deletePreview', {
      botId: 'bot-1',
      sessionId: 'sess-shared',
      origin: { principalId: OWNER_PRINCIPAL_ID },
    });
    assert.equal(delPreviewRes.ok, true);
    if (delPreviewRes.ok) {
      const val = delPreviewRes.value as { memoryIds: string[]; scheduleIds: string[] };
      assert.deepEqual(val.memoryIds, []);
      assert.deepEqual(val.scheduleIds, []);
    }

    // Authoritative origin forwarding on followUps.respond, runs.updateQueued, runs.lockQueuedEdit.
    assert.equal(
      (
        await gateway.dispatchInvoke(memberDevice, 'followUps.respond', {
          id: 'fu-1',
          botId: 'bot-1',
          requestId: 'req-fu-gw',
          text: 'follow-up response',
          origin: { principalId: OWNER_PRINCIPAL_ID },
        })
      ).ok,
      true,
    );
    await gateway.dispatchInvoke(memberDevice, 'runs.updateQueued', {
      runId: env.memberQueuedRun.id,
      text: 'safe edit',
      origin: { principalId: OWNER_PRINCIPAL_ID },
    });
    await gateway.dispatchInvoke(memberDevice, 'runs.lockQueuedEdit', {
      runId: env.memberQueuedRun.id,
      locked: true,
      origin: { principalId: OWNER_PRINCIPAL_ID },
    });
    for (const action of ['followUps.respond', 'runs.updateQueued', 'runs.lockQueuedEdit']) {
      const call = forwardedCalls.find((c) => c.action === action);
      assert.equal(
        (call?.input.origin as Data | undefined)?.principalId,
        env.member.id,
        `${action} must forward authoritative principalId`,
      );
    }

    // Auto-subscribe delta-sync-v1 coverage for all 6 newly added actions (including followUps.respond above).
    assert.equal(
      (
        await gateway.dispatchInvoke(memberDevice, 'runs.steerActive', {
          botId: 'bot-1',
          sessionId: 'sess-shared',
          text: 'steer',
        })
      ).ok,
      true,
    );
    assert.equal(
      (await gateway.dispatchInvoke(memberDevice, 'groupChats.retry', { runId: env.memberGroupRun.id })).ok,
      true,
    );
    assert.equal(
      (
        await gateway.dispatchInvoke(memberDevice, 'schedules.runNow', {
          scheduleId: 'sch-1',
          requestId: 'r-s1',
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await gateway.dispatchInvoke(memberDevice, 'remote.switchOfferRespond', {
          runId: env.memberBotRun.id,
          accept: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await gateway.dispatchInvoke(memberDevice, 'inbox.batchAction', {
          action: 'retry_run',
          targets: [{ itemId: 'failed_bot_turn:sess-shared' }],
        })
      ).ok,
      true,
    );

    // Seed matching runs so eventBus ACL permits delivering deltas to dev-member for every auto-subscribed topic.
    for (const autoRunId of [
      'run-auto-steer',
      'run-auto-followup',
      'run-auto-group-retry',
      'run-auto-sched',
      'run-auto-switch',
      'run-auto-inbox-1',
      'run-auto-inbox-2',
    ]) {
      env.store.put('runs', {
        id: autoRunId,
        status: 'running',
        lastSeq: 1,
        createdAt: 2000,
        text: '',
        request: {
          requestId: `req-${autoRunId}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-shared' },
          origin: { kind: 'remote_mobile', principalId: env.member.id },
        },
      });
      emitted.length = 0;
      eventBus.emitRunEvent(autoRunId, 2, 'delta', { text: 'ok' });
      eventBus.flushDeviceRunDeltas('dev-member');
      assert.ok(
        emitted.some((msg) => msg.kind === 'topic.event' && msg.topic === `run:${autoRunId}`),
        `Expected delta-sync-v1 auto-subscription for topic run:${autoRunId}`,
      );
    }
  } finally {
    env.cleanup();
  }
});

test('ACL ratchet: every non-owner read/custom action is classified, result-filter coverage holds, and compound selectors fail closed', () => {
  const env = createRatchetEnv();
  try {
    const nonOwnerReadActions = Object.entries(REMOTE_ACTION_CONTRACTS)
      .filter(([action, spec]) => spec.kind === 'read' && RPC_ACL_POLICIES[action]?.kind !== 'owner_only')
      .map(([action]) => action);

    const allReadSets = [
      RESULT_FILTERED_READ_ACTIONS,
      GATEWAY_SCOPED_READ_ACTIONS,
      POLICY_GATED_SCOPED_READ_ACTIONS,
      SAFE_PUBLIC_METADATA_READ_ACTIONS,
    ];

    const unclassified = nonOwnerReadActions.filter((action) => !allReadSets.some((set) => set.has(action)));
    assert.deepEqual(
      unclassified,
      [],
      `Unclassified non-owner read actions require ACL & result-filter audit: ${unclassified.join(', ')}`,
    );

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const set of allReadSets) {
      for (const action of set) {
        if (seen.has(action)) duplicates.push(action);
        seen.add(action);
      }
    }
    assert.deepEqual(duplicates, [], `Read actions cannot appear in multiple ratchet sets: ${duplicates.join(', ')}`);

    const stale = [...seen].filter((action) => !nonOwnerReadActions.includes(action));
    assert.deepEqual(stale, [], `Stale read actions in ratchet classification: ${stale.join(', ')}`);

    const missingResultFilters = [...RESULT_FILTERED_READ_ACTIONS].filter(
      (action) => !REGISTERED_RPC_RESULT_FILTER_ACTIONS.has(action),
    );
    assert.deepEqual(
      missingResultFilters,
      [],
      `Read actions requiring result-filters are missing entries in RPC_RESULT_FILTERS: ${missingResultFilters.join(', ')}`,
    );

    // Compound selector safety on turnChanges.list / get / applyAction and controlActions.list.
    env.store.put('flows', { id: 'flow-secret', name: 'Private Flow', archived: false });
    env.store.put('bots', { id: 'bot-secret', name: 'Private Bot', role: 'Secret', archived: false });
    env.store.put('bot_sessions', {
      id: 'sess-owner-private',
      botId: 'bot-1',
      title: 'Owner Private',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
    });
    env.store.put('runs', {
      id: 'run-secret-flow',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 1006,
      text: '',
      request: {
        requestId: 'req-secret-flow',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-secret' },
        target: {},
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } satisfies Run);
    env.store.put('turn_change_sets', {
      id: 'cs-secret-flow',
      botId: 'flow:flow-secret',
      sessionId: 'flow-run-1',
      runId: 'run-secret-flow',
    });

    // Mixing botId + flowId on turnChanges.list/get MUST fail closed (no parameter shadowing).
    assert.equal(
      env.enforcer.authorizeRpc(env.member, 'turnChanges.list', { botId: 'bot-1', flowId: 'flow-secret' }).allowed,
      false,
    );
    assert.equal(
      env.enforcer.authorizeRpc(env.member, 'turnChanges.get', {
        botId: 'bot-1',
        flowId: 'flow-secret',
        changeSetId: 'cs-secret-flow',
      }).allowed,
      false,
    );
    // Unauthorized flowId without botId MUST return FLOW_NOT_FOUND.
    const unauthFlowChanges = env.enforcer.authorizeRpc(env.member, 'turnChanges.list', { flowId: 'flow-secret' });
    assert.equal(unauthFlowChanges.allowed, false);
    assert.equal(unauthFlowChanges.code, 'FLOW_NOT_FOUND');

    // controlActions.list: passing authorized botId alongside unauthorized runId MUST NOT short-circuit.
    const shadowedControl = env.enforcer.authorizeRpc(env.member, 'controlActions.list', {
      botId: 'bot-1',
      runId: 'run-secret-flow',
    });
    assert.equal(shadowedControl.allowed, false);
    assert.equal(shadowedControl.code, 'RUN_NOT_FOUND');

    // controlActions.list: bare botId without sessionId or runId is forbidden for non-owners.
    const bareBotControl = env.enforcer.authorizeRpc(env.member, 'controlActions.list', { botId: 'bot-1' });
    assert.equal(bareBotControl.allowed, false);
    assert.equal(bareBotControl.code, 'ACL_FORBIDDEN');

    // followUps.list: unauthorized and nonexistent bots return uniform BOT_NOT_FOUND (no existence oracle).
    const unauthFu = env.enforcer.authorizeRpc(env.member, 'followUps.list', { botId: 'bot-secret' });
    const missingFu = env.enforcer.authorizeRpc(env.member, 'followUps.list', { botId: 'bot-does-not-exist' });
    assert.equal(unauthFu.allowed, false);
    assert.equal(unauthFu.code, 'BOT_NOT_FOUND');
    assert.equal(missingFu.allowed, false);
    assert.equal(missingFu.code, 'BOT_NOT_FOUND');
  } finally {
    env.cleanup();
  }
});
