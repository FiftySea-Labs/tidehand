import type { Run } from '../../../shared/host';
import type { ProjectFsDeltaEvent } from '../../../shared/projects';
import { isInternalProactiveReflectionRun } from '../../domains/bots/run-lifecycle';
import type { RemoteEventBus } from '../../remote/event-bus';

const BOT_SESSION_BROADCAST_RUN_EVENTS = new Set([
  'queued',
  'preparing',
  'started',
  'resumed',
  'steer_injected',
  'settled',
]);

/**
 * Returns true when a 1:1 BOT runtime event should emit a coalesced `sessions.changed`
 * invalidation to remote clients so cross-device sends, resumes, steers, and settlements
 * appear in real time while group-chat member runs and silent internal proactive
 * reflection runs stay excluded.
 */
export function shouldEmitBotSessionsChangedForRunEvent(run: Pick<Run, 'request'>, eventType: string): boolean {
  return (
    run.request.executor.kind === 'bot' &&
    run.request.trigger !== 'group_message' &&
    !run.request.target.groupChatId &&
    !isInternalProactiveReflectionRun(run) &&
    BOT_SESSION_BROADCAST_RUN_EVENTS.has(eventType)
  );
}

/**
 * Returns true when a group-chat member BOT runtime event should emit a coalesced
 * `group.sessions.changed` invalidation on `group:<groupChatId>:sessions`.
 */
export function shouldEmitGroupSessionsChangedForRunEvent(run: Pick<Run, 'request'>, eventType: string): boolean {
  return (
    run.request.trigger === 'group_message' &&
    Boolean(run.request.target.groupChatId) &&
    BOT_SESSION_BROADCAST_RUN_EVENTS.has(eventType)
  );
}

export interface RemoteDomainHooks {
  botGroupsChanged?: () => void;
  memoryChanged?: (botId: string, epoch: number) => void;
  groupChatChanged?: (groupChatId: string, groupSessionId?: string) => void;
  sessionCompacted?: (botId: string, sessionId: string) => void;
  sessionChanged?: (botId: string, sessionId: string) => void;
  skillsHotReload?: (skillId: string) => void;
  projectFsChanged?: (event: ProjectFsDeltaEvent) => void;
  aclChanged?: (principalId: string) => void;
}

/**
 * Binds deferred domain-level change hooks to the remote gateway revision counter
 * and remote event bus so LAN/Relay clients stay in sync on group, skill, and compaction changes.
 */
export function bindRemoteDomainHooks(
  hooks: RemoteDomainHooks,
  deps: {
    bumpSyncRevision: () => void;
    eventBus: Pick<
      RemoteEventBus,
      | 'emitSidebarChanged'
      | 'emitGroupSessionsChanged'
      | 'emitBotSessionsChanged'
      | 'emitProjectFsChanged'
      | 'emitMemoryChanged'
    >;
    onSkillsChanged: (skillId: string) => void;
    onAclChanged?: (principalId: string) => void;
  },
): void {
  hooks.botGroupsChanged = () => {
    deps.bumpSyncRevision();
    deps.eventBus.emitSidebarChanged();
  };
  hooks.memoryChanged = (botId, epoch) => {
    deps.eventBus.emitMemoryChanged(botId, epoch);
  };
  hooks.groupChatChanged = (groupChatId, groupSessionId) => {
    deps.bumpSyncRevision();
    deps.eventBus.emitGroupSessionsChanged(groupChatId, groupSessionId);
  };
  hooks.sessionCompacted = (botId, sessionId) => {
    deps.bumpSyncRevision();
    deps.eventBus.emitBotSessionsChanged(botId, sessionId);
  };
  hooks.sessionChanged = (botId, sessionId) => {
    deps.bumpSyncRevision();
    deps.eventBus.emitBotSessionsChanged(botId, sessionId);
  };
  hooks.skillsHotReload = (skillId) => {
    deps.onSkillsChanged(skillId);
    deps.bumpSyncRevision();
    deps.eventBus.emitSidebarChanged();
  };
  hooks.projectFsChanged = (event) => {
    deps.eventBus.emitProjectFsChanged(event);
  };
  hooks.aclChanged = (principalId) => {
    deps.onAclChanged?.(principalId);
  };
}

export function createRemoteDomainCallbacks(remoteHooks: RemoteDomainHooks) {
  return {
    onBotGroupsChanged: () => remoteHooks.botGroupsChanged?.(),
    onMemoryChanged: (botId: string, epoch: number) => remoteHooks.memoryChanged?.(botId, epoch),
    onGroupChatChanged: (id: string, sid?: string) => remoteHooks.groupChatChanged?.(id, sid),
    onSessionCompacted: (botId: string, sid: string) => remoteHooks.sessionCompacted?.(botId, sid),
    onSkillsHotReload: (skillId: string) => remoteHooks.skillsHotReload?.(skillId),
  };
}

export function createProjectHostDomainCallbacks(deps: {
  remoteHooks: RemoteDomainHooks;
  onProjectFsChanged?: (event: ProjectFsDeltaEvent) => void;
  onChange: (hint?: { scopes?: string[] }) => void;
}) {
  return {
    onProjectFsChanged: (event: ProjectFsDeltaEvent) => {
      deps.onProjectFsChanged?.(event);
      deps.remoteHooks.projectFsChanged?.(event);
      deps.onChange({
        scopes:
          event.manifestChanged || event.automationsChanged || event.memoryChanged
            ? ['projects', 'schedules', 'project_files']
            : ['project_files'],
      });
    },
    onAclChanged: (principalId: string) => {
      deps.remoteHooks.aclChanged?.(principalId);
      deps.onChange({ scopes: ['remote'] });
    },
  };
}

export function createScheduleAutoPauseHandler(deps: {
  notifyInbox: () => void;
  onChange: () => void;
  sendUrgentPush: (params: {
    runId: string;
    scheduleId?: string;
    sessionId?: string;
    botId?: string;
    flowId?: string;
    entityKind?: 'bot' | 'flow' | 'group';
    entityName: string;
    status: 'failed';
    summary?: string;
    autoPaused?: { consecutiveBlocks: number; reason: string };
    urgent: boolean;
  }) => Promise<unknown>;
}) {
  return (ev: {
    scheduleId: string;
    scheduleName: string;
    executor?: { kind: 'bot' | 'flow'; id: string };
    sessionId?: string;
    reason: string;
    consecutiveBlocks: number;
    autoPausedAt: number;
  }) => {
    deps.notifyInbox();
    deps.onChange();
    const executorKind = ev.executor?.kind === 'flow' ? 'flow' : 'bot';
    void deps
      .sendUrgentPush({
        runId: `schedule-autopause:${ev.scheduleId}:${ev.autoPausedAt}`,
        scheduleId: ev.scheduleId,
        sessionId: ev.sessionId,
        ...(ev.executor?.kind === 'bot' ? { botId: ev.executor.id } : {}),
        ...(ev.executor?.kind === 'flow' ? { flowId: ev.executor.id } : {}),
        entityKind: executorKind,
        entityName: ev.scheduleName,
        status: 'failed',
        autoPaused: {
          consecutiveBlocks: ev.consecutiveBlocks,
          reason: ev.reason,
        },
        urgent: true,
      })
      .catch(() => {
        // Best-effort push notification on schedule auto-pause.
      });
  };
}

export function createBriefingDeliveredHandler(deps: {
  notifyBriefing: (params: {
    key: string;
    botId: string;
    botName?: string;
    sessionId: string;
    count?: number;
    title: string;
    body: string;
  }) => void;
  sendBriefingPush: (params: {
    runId: string;
    sessionId: string;
    botId?: string;
    entityKind?: 'bot' | 'flow' | 'group';
    entityName: string;
    briefingTitle?: string;
    briefingCount?: number;
    status: 'succeeded';
    summary?: string;
    isProactive: true;
    botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  }) => Promise<unknown>;
}) {
  return (info: {
    botId: string;
    botName: string;
    sessionId: string;
    count?: number;
    title: string;
    summary: string;
    botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  }) => {
    if (info.botNotificationLevel === 'muted') return;
    const key = `briefing:${info.botId}:${Date.now()}`;
    deps.notifyBriefing({
      key,
      botId: info.botId,
      botName: info.botName,
      sessionId: info.sessionId,
      count: info.count,
      title: info.title,
      body: info.summary,
    });
    void deps
      .sendBriefingPush({
        runId: key,
        sessionId: info.sessionId,
        botId: info.botId,
        entityKind: 'bot',
        entityName: info.botName,
        ...(info.title ? { briefingTitle: info.title } : {}),
        ...(typeof info.count === 'number' ? { briefingCount: info.count } : {}),
        status: 'succeeded',
        ...(info.summary ? { summary: info.summary.slice(0, 400) } : {}),
        isProactive: true,
        botNotificationLevel: info.botNotificationLevel,
      })
      .catch(() => {
        // Best-effort briefing push delivery.
      });
  };
}

export function createHostRetentionPruner(deps: {
  pruneRetention?: () => { prunedRuns: number; deletedEvents: number; prunedScheduleOccurrences?: number } | undefined;
  runExpiredScheduleCleanup?: () =>
    | { deletedSchedules: number; deletedOrphanOccurrences: number; deletedOrphanDigests: number }
    | undefined;
  isClosed: () => boolean;
  onPruned: (res: { prunedRuns: number; deletedEvents: number; prunedScheduleOccurrences?: number }) => void;
  onError: (error: unknown) => void;
}) {
  let initTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  const runPrune = () => {
    if (deps.isClosed()) return;
    try {
      const res = deps.pruneRetention?.();
      if (res && (res.prunedRuns > 0 || res.deletedEvents > 0 || (res.prunedScheduleOccurrences ?? 0) > 0)) {
        deps.onPruned(res);
      }
    } catch (error) {
      deps.onError(error);
    }
    try {
      deps.runExpiredScheduleCleanup?.();
    } catch (error) {
      deps.onError(error);
    }
  };
  return {
    start() {
      if ((!deps.pruneRetention && !deps.runExpiredScheduleCleanup) || deps.isClosed() || initTimer || intervalTimer)
        return;
      initTimer = setTimeout(() => {
        initTimer = undefined;
        runPrune();
      }, 15_000);
      initTimer.unref();
      intervalTimer = setInterval(runPrune, 24 * 60 * 60 * 1000);
      intervalTimer.unref();
    },
    stop() {
      if (initTimer) clearTimeout(initTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      initTimer = undefined;
      intervalTimer = undefined;
    },
  };
}
