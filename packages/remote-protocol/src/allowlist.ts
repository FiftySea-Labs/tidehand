/**
 * Default-deny remote action allowlist shared by the mobile client (fast-fail)
 * and the Mac desktop host gateway (authoritative enforcement).
 *
 * Any host action not listed in REMOTE_READ_ACTIONS, REMOTE_WRITE_ACTIONS, or
 * an enabled capability in REMOTE_CAPABILITY_ACTIONS is rejected with
 * REMOTE_ACTION_NOT_ALLOWED.
 */

/** Tier A: P0 read-only actions (all outputs pass through the host remote projector). */
export const REMOTE_READ_ACTIONS = [
  'bots.list',
  'bots.get',
  'conversations.list',
  'conversations.page',
  'conversations.search',
  'conversations.context',
  'conversations.exportMarkdown',
  'conversations.deletePreview',
  'memory.list',
  'memory.search',
  'memory.budget',
  'followUps.list',
  'flows.list',
  'flows.get',
  'flows.history',
  'flows.version',
  'flows.exportMarkdown',
  'schedules.list',
  'schedules.occurrences',
  'runs.list',
  'runs.get',
  'runs.events',
  'runs.children',
  'runs.steerCapability',
  'attention.list',
  'attention.getFullPayload',
  'models.list',
  'appearance.get',
  'avatars.get',
  'attachments.list',
  'artifacts.list',
  'turnChanges.list',
  'turnChanges.get',
  'controlActions.list',
  'remote.transferPullChunk',
  'remote.hostSummary',
  'models.readinessSummary',
  'onboarding.probe',
  'onboarding.templates',
] as const;

/** Tier B: P0 controlled write actions (all tagged with remote_mobile origin and guardrails). */
export const REMOTE_WRITE_ACTIONS = [
  'conversations.create',
  'conversations.rename',
  'conversations.archive',
  'conversations.restore',
  'conversations.send',
  'conversations.retry',
  'conversations.editAndResend',
  'conversations.compact',
  'conversations.setPlanMode',
  'conversations.fork',
  'runs.cancel',
  'runs.updateQueued',
  'runs.lockQueuedEdit',
  'runs.reorderQueued',
  'runs.steerActive',
  'runs.promoteQueuedToSteer',
  'attention.respond',
  'mcpApps.recordA2uiAction',
  'followUps.respond',
  'followUps.ignore',
  'followUps.close',
  'flows.start',
  'flows.rerun',
  'flows.handoffToBot',
  'schedules.setEnabled',
  'schedules.runNow',
  'remote.switchOfferRespond',
  'remote.transferInit',
  'remote.transferCommit',
  'remote.transferCancel',
  'remote.botSelectModel',
  'avatars.upload',
  'controlActions.undo',
] as const;

/** Tier C: P1 capability-gated actions enabled only when both peers advertise the capability. */
export const REMOTE_CAPABILITY_ACTIONS: Readonly<Record<string, { capability: string; kind: 'read' | 'write' }>> = {
  'turnChanges.applyAction': { capability: 'diff-v1', kind: 'write' },
  'conversations.rewindPreview': { capability: 'diff-v1', kind: 'read' },
  'conversations.rewindCommit': { capability: 'diff-v1', kind: 'write' },
  'workspace.listFiles': { capability: 'diff-v1', kind: 'read' },
  'remote.workspaceReadFile': { capability: 'diff-v1', kind: 'read' },
  'dictation.transcribe': { capability: 'voice-host-stt-v1', kind: 'write' },
  'remote.pushRegister': { capability: 'push-seal-v1', kind: 'write' },
  'remote.pushUnregister': { capability: 'push-seal-v1', kind: 'write' },
  'remote.getPushPreferences': { capability: 'push-seal-v1', kind: 'read' },
  'remote.setPushNotificationLevel': { capability: 'push-seal-v1', kind: 'write' },
  'remote.testPush': { capability: 'push-seal-v1', kind: 'write' },
  'remote.syncSnapshot': { capability: 'sync-v1', kind: 'read' },
  'conversations.openBot': { capability: 'delta-sync-v1', kind: 'read' },
  // BOT Grouping & Host-synced sidebar preferences (bot-groups-v1)
  'botGroups.list': { capability: 'bot-groups-v1', kind: 'read' },
  'botGroups.create': { capability: 'bot-groups-v1', kind: 'write' },
  'botGroups.rename': { capability: 'bot-groups-v1', kind: 'write' },
  'botGroups.reorder': { capability: 'bot-groups-v1', kind: 'write' },
  'botGroups.assign': { capability: 'bot-groups-v1', kind: 'write' },
  'botGroups.delete': { capability: 'bot-groups-v1', kind: 'write' },
  'sidebarPrefs.get': { capability: 'bot-groups-v1', kind: 'read' },
  'sidebarPrefs.togglePin': { capability: 'bot-groups-v1', kind: 'write' },
  'sidebarPrefs.setSortMode': { capability: 'bot-groups-v1', kind: 'write' },
  'sidebarPrefs.reorder': { capability: 'bot-groups-v1', kind: 'write' },
  // Flow Grouping (flow-groups-v1)
  'flowGroups.list': { capability: 'flow-groups-v1', kind: 'read' },
  'flowGroups.create': { capability: 'flow-groups-v1', kind: 'write' },
  'flowGroups.rename': { capability: 'flow-groups-v1', kind: 'write' },
  'flowGroups.reorder': { capability: 'flow-groups-v1', kind: 'write' },
  'flowGroups.assign': { capability: 'flow-groups-v1', kind: 'write' },
  'flowGroups.delete': { capability: 'flow-groups-v1', kind: 'write' },
  // Native Multi-BOT Group Chats (group-chat-v1)
  'groupChats.list': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.get': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.sessions.list': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.messages.page': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.rounds.get': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.sessions.create': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.send': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.cancelRound': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.cancelMemberRun': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.retry': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.save': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.updateMembers': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.archive': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.restore': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.deletePreview': { capability: 'group-chat-v1', kind: 'read' },
  'groupChats.delete': { capability: 'group-chat-v1', kind: 'write' },
  'groupChats.createFromBot': { capability: 'group-chat-v1', kind: 'write' },
  // Mobile core creation, management & media alignment (mobile-manage-v1)
  'remote.botCreate': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.botUpdate': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.botArchive': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.botRestore': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.botDeletePreview': { capability: 'mobile-manage-v1', kind: 'read' },
  'remote.botDelete': { capability: 'mobile-manage-v1', kind: 'write' },
  'flows.templates': { capability: 'mobile-manage-v1', kind: 'read' },
  'flows.setPaused': { capability: 'mobile-manage-v1', kind: 'write' },
  'flows.saveLayout': { capability: 'mobile-manage-v1', kind: 'write' },
  'flows.applyOps': { capability: 'mobile-manage-v1', kind: 'write' },
  'flows.rollbackVersion': { capability: 'mobile-manage-v1', kind: 'write' },
  'flows.retrospective.list': { capability: 'unified-inbox-v1', kind: 'read' },
  'flows.retrospective.trigger': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.retrospective.apply': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.retrospective.rollback': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.retrospective.dismiss': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.retrospective.undo': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.retrospective.handoffToBot': { capability: 'unified-inbox-v1', kind: 'write' },
  'flows.exportFile': { capability: 'mobile-manage-v1', kind: 'read' },
  'flows.importFile': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.flowSave': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.flowArchive': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.flowRestore': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.flowDelete': { capability: 'mobile-manage-v1', kind: 'write' },
  'schedules.preview': { capability: 'mobile-manage-v1', kind: 'read' },
  'remote.scheduleSave': { capability: 'mobile-manage-v1', kind: 'write' },
  'remote.scheduleDelete': { capability: 'mobile-manage-v1', kind: 'write' },
  'memory.save': { capability: 'mobile-manage-v1', kind: 'write' },
  'memory.delete': { capability: 'mobile-manage-v1', kind: 'write' },
  'profile.get': { capability: 'mobile-manage-v1', kind: 'read' },
  'profile.save': { capability: 'mobile-manage-v1', kind: 'write' },
  'memory.candidates': { capability: 'mobile-manage-v1', kind: 'read' },
  'memory.applyCandidate': { capability: 'mobile-manage-v1', kind: 'write' },
  'memory.rejectCandidate': { capability: 'mobile-manage-v1', kind: 'write' },
  'conversations.askSideQuestion': { capability: 'mobile-manage-v1', kind: 'write' },
  'conversations.delete': { capability: 'mobile-manage-v1', kind: 'write' },
  'conversations.deleteMessage': { capability: 'mobile-manage-v1', kind: 'write' },
  'botTasks.list': { capability: 'mobile-manage-v1', kind: 'read' },
  'botTasks.cancel': { capability: 'mobile-manage-v1', kind: 'write' },
  // Global cross-entity search with M18 ACL filtering (search-v1)
  'search.global': { capability: 'search-v1', kind: 'read' },
  // Read-only usage analytics & personal quota inspection (usage-v1)
  'usage.dashboard': { capability: 'usage-v1', kind: 'read' },
  'usage.summary': { capability: 'usage-v1', kind: 'read' },
  'usage.breakdown': { capability: 'usage-v1', kind: 'read' },
  'usage.quotas': { capability: 'usage-v1', kind: 'read' },
  // Desensitized MCP/Skill light management & workspace tree (capabilities-manage-v1)
  'tools.list': { capability: 'capabilities-manage-v1', kind: 'read' },
  'tools.listOptOuts': { capability: 'capabilities-manage-v1', kind: 'read' },
  'tools.clearOptOuts': { capability: 'capabilities-manage-v1', kind: 'write' },
  'tools.bindServer': { capability: 'capabilities-manage-v1', kind: 'write' },
  'tools.unbindServer': { capability: 'capabilities-manage-v1', kind: 'write' },
  'tools.setEnabled': { capability: 'capabilities-manage-v1', kind: 'write' },
  'skills.list': { capability: 'capabilities-manage-v1', kind: 'read' },
  'skills.listSystem': { capability: 'capabilities-manage-v1', kind: 'read' },
  'skills.listForExecutor': { capability: 'capabilities-manage-v1', kind: 'read' },
  'skills.inspect': { capability: 'capabilities-manage-v1', kind: 'read' },
  'skills.listOptOuts': { capability: 'capabilities-manage-v1', kind: 'read' },
  'skills.clearOptOuts': { capability: 'capabilities-manage-v1', kind: 'write' },
  'skills.bind': { capability: 'capabilities-manage-v1', kind: 'write' },
  'skills.unbind': { capability: 'capabilities-manage-v1', kind: 'write' },
  'skills.setEnabled': { capability: 'capabilities-manage-v1', kind: 'write' },
  'computer.listOptOuts': { capability: 'capabilities-manage-v1', kind: 'read' },
  'channels.list': { capability: 'capabilities-manage-v1', kind: 'read' },
  'workspace.tree': { capability: 'capabilities-manage-v1', kind: 'read' },
  // Unified composer @ mentions & per-conversation status/actions (composer-ux-v1)
  'composer.mentionCatalog': { capability: 'composer-ux-v1', kind: 'read' },
  'conversations.setPinned': { capability: 'composer-ux-v1', kind: 'write' },
  'conversations.markRead': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.rename': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.setPinned': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.markRead': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.archive': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.restore': { capability: 'composer-ux-v1', kind: 'write' },
  'groupChats.sessions.delete': { capability: 'composer-ux-v1', kind: 'write' },
  // Workspace Library aggregation, lightweight preview & cross-bot reuse (library-v1)
  'library.list': { capability: 'library-v1', kind: 'read' },
  'library.get': { capability: 'library-v1', kind: 'read' },
  'library.preview': { capability: 'library-v1', kind: 'read' },
  'library.stageToTarget': { capability: 'library-v1', kind: 'write' },
  // Proactive BOT check-ins, Quiet Hours, watchers, waits & feedback actions (proactive-v1)
  'proactive.getConfig': { capability: 'proactive-v1', kind: 'read' },
  'proactive.saveConfig': { capability: 'proactive-v1', kind: 'write' },
  'proactive.listAuditLogs': { capability: 'proactive-v1', kind: 'read' },
  'proactive.listBriefings': { capability: 'proactive-v1', kind: 'read' },
  'proactive.feedbackAction': { capability: 'proactive-v1', kind: 'write' },
  'proactive.runCheckNow': { capability: 'proactive-v1', kind: 'write' },
  'watchers.list': { capability: 'proactive-v1', kind: 'read' },
  'watchers.setEnabled': { capability: 'proactive-v1', kind: 'write' },
  'waits.list': { capability: 'proactive-v1', kind: 'read' },
  'waits.close': { capability: 'proactive-v1', kind: 'write' },
  'webhooks.list': { capability: 'proactive-v1', kind: 'read' },
  'bots.setNotificationLevel': { capability: 'proactive-v1', kind: 'write' },
  'settings.getQuietHours': { capability: 'proactive-v1', kind: 'read' },
  'settings.setQuietHours': { capability: 'proactive-v1', kind: 'write' },
  // Lightweight Owner-only inbound webhook management for Mobile (webhook-remote-v1)
  'webhooks.getRelayStatus': { capability: 'webhook-remote-v1', kind: 'read' },
  'webhooks.listDeliveries': { capability: 'webhook-remote-v1', kind: 'read' },
  'webhooks.setEnabled': { capability: 'webhook-remote-v1', kind: 'write' },
  'webhooks.rotateUrl': { capability: 'webhook-remote-v1', kind: 'write' },
  // Memory overflow, pinning, expiry, soft-archiving & batch curation undo (memory-lifecycle-v1)
  'memory.setTier': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.setPinned': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.setExpiry': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.restoreRetired': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.curationHistory': { capability: 'memory-lifecycle-v1', kind: 'read' },
  'memory.curateNow': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.previewUndoCurationBatch': { capability: 'memory-lifecycle-v1', kind: 'read' },
  'memory.undoCurationBatch': { capability: 'memory-lifecycle-v1', kind: 'write' },
  'memory.curationSettings': { capability: 'memory-lifecycle-v1', kind: 'read' },
  'memory.saveCurationSettings': { capability: 'memory-lifecycle-v1', kind: 'write' },
  // Unified Inbox expansion & flat batch processing (unified-inbox-v1)
  'inbox.snapshot': { capability: 'unified-inbox-v1', kind: 'read' },
  'inbox.dismiss': { capability: 'unified-inbox-v1', kind: 'write' },
  'inbox.undismiss': { capability: 'unified-inbox-v1', kind: 'write' },
  'inbox.batchAction': { capability: 'unified-inbox-v1', kind: 'write' },
  'inbox.markAllRead': { capability: 'unified-inbox-v1', kind: 'write' },
  'inbox.undo': { capability: 'unified-inbox-v1', kind: 'write' },
  // Owner-only read-only host health & workspace settings overview (settings-overview-v1)
  'settings.getOverview': { capability: 'settings-overview-v1', kind: 'read' },
  // Owner-only guided onboarding & zero-config free model activation (onboarding-v1)
  'onboarding.planBlueprint': { capability: 'onboarding-v1', kind: 'write' },
  'onboarding.commitBlueprint': { capability: 'onboarding-v1', kind: 'write' },
  'models.connectFreeOpenCode': { capability: 'onboarding-v1', kind: 'write' },
  'remote.openDesktopSettings': { capability: 'onboarding-v1', kind: 'write' },
  // Owner-only remote RFC 8628 Device Code model sign-in (device-oauth-v1, tokens stay on Host)
  'models.startRemoteDeviceOAuth': { capability: 'device-oauth-v1', kind: 'write' },
  'models.oauthStatus': { capability: 'device-oauth-v1', kind: 'read' },
  'models.cancelOAuth': { capability: 'device-oauth-v1', kind: 'write' },
  'models.commitOAuthConnection': { capability: 'device-oauth-v1', kind: 'write' },
};

/**
 * Tier D: Permanently forbidden desktop-only actions documented explicitly for
 * security audits and regression tests. Never add these to the allowlist.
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

export const REMOTE_READ_ACTION_SET: ReadonlySet<string> = new Set(REMOTE_READ_ACTIONS);
export const REMOTE_WRITE_ACTION_SET: ReadonlySet<string> = new Set(REMOTE_WRITE_ACTIONS);
export const REMOTE_ACTION_ALLOWLIST: ReadonlySet<string> = new Set([...REMOTE_READ_ACTIONS, ...REMOTE_WRITE_ACTIONS]);

/** Read-only list actions eligible for per-device single-flight coalescing. */
export const COALESCABLE_READ_ACTIONS: ReadonlySet<string> = new Set([
  'bots.list',
  'botGroups.list',
  'flowGroups.list',
  'groupChats.list',
  'flows.list',
  'runs.list',
  'attention.list',
  'inbox.snapshot',
  'schedules.list',
  'models.list',
  'avatars.get',
  'remote.hostSummary',
  'conversations.openBot',
  'search.global',
  'usage.dashboard',
  'usage.summary',
  'usage.breakdown',
  'usage.quotas',
  'tools.list',
  'tools.listOptOuts',
  'skills.list',
  'skills.listSystem',
  'skills.listForExecutor',
  'skills.inspect',
  'skills.listOptOuts',
  'computer.listOptOuts',
  'channels.list',
  'workspace.tree',
  'composer.mentionCatalog',
]);

export const DEFAULT_REMOTE_RPC_TIMEOUT_MS = 20_000;

/** Per-action timeout overrides (ms) to prevent false offline detection on long operations. */
export const REMOTE_ACTION_TIMEOUT_MS: Readonly<Record<string, number>> = {
  'bots.list': 12_000,
  'botGroups.list': 12_000,
  'flowGroups.list': 12_000,
  'groupChats.list': 12_000,
  'groupChats.sessions.list': 12_000,
  'groupChats.messages.page': 12_000,
  'flows.list': 12_000,
  'runs.list': 12_000,
  'attention.list': 12_000,
  'inbox.snapshot': 12_000,
  'inbox.batchAction': 30_000,
  'schedules.list': 12_000,
  'channels.list': 12_000,
  'remote.hostSummary': 12_000,
  'conversations.list': 12_000,
  'conversations.page': 12_000,
  'conversations.openBot': 12_000,
  'conversations.compact': 300_000,
  'conversations.rewindCommit': 90_000,
  'turnChanges.applyAction': 90_000,
  'dictation.transcribe': 60_000,
  'tools.setEnabled': 45_000,
  'memory.curateNow': 60_000,
};

export function getRemoteActionTimeoutMs(action: string): number {
  return REMOTE_ACTION_TIMEOUT_MS[action] ?? DEFAULT_REMOTE_RPC_TIMEOUT_MS;
}

export function getRemoteActionKind(
  action: string,
  enabledCapabilities?: ReadonlySet<string>,
): 'read' | 'write' | 'denied' {
  if (REMOTE_READ_ACTION_SET.has(action)) return 'read';
  if (REMOTE_WRITE_ACTION_SET.has(action)) return 'write';
  const gated = REMOTE_CAPABILITY_ACTIONS[action];
  if (gated && enabledCapabilities?.has(gated.capability)) {
    return gated.kind;
  }
  return 'denied';
}

export function isRemoteActionAllowed(action: string, enabledCapabilities?: ReadonlySet<string>): boolean {
  return getRemoteActionKind(action, enabledCapabilities) !== 'denied';
}

/**
 * Computes a stable 32-bit FNV-1a hex fingerprint of the active remote action
 * allowlist so desktop and mobile can detect skew during session.hello/ready.
 */
export function computeAllowlistHash(enabledCapabilities?: ReadonlySet<string>): string {
  const actions = [...REMOTE_ACTION_ALLOWLIST];
  if (enabledCapabilities) {
    for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
      if (enabledCapabilities.has(meta.capability)) actions.push(action);
    }
  }
  const sorted = actions.sort().join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < sorted.length; i++) {
    hash ^= sorted.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
