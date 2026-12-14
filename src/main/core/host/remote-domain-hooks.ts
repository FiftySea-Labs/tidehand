import type { RemoteEventBus } from '../../remote/event-bus';

export interface RemoteDomainHooks {
  botGroupsChanged?: () => void;
  groupChatChanged?: (groupChatId: string, groupSessionId?: string) => void;
  sessionCompacted?: (botId: string, sessionId: string) => void;
  sessionChanged?: (botId: string, sessionId: string) => void;
  skillsHotReload?: (skillId: string) => void;
}

/**
 * Binds deferred domain-level change hooks to the remote gateway revision counter
 * and remote event bus so LAN/Relay clients stay in sync on group, skill, and compaction changes.
 */
export function bindRemoteDomainHooks(
  hooks: RemoteDomainHooks,
  deps: {
    bumpSyncRevision: () => void;
    eventBus: Pick<RemoteEventBus, 'emitSidebarChanged' | 'emitGroupSessionsChanged' | 'emitBotSessionsChanged'>;
    onSkillsChanged: (skillId: string) => void;
  },
): void {
  hooks.botGroupsChanged = () => {
    deps.bumpSyncRevision();
    deps.eventBus.emitSidebarChanged();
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
}

export function createScheduleAutoPauseHandler(deps: {
  notifyInbox: () => void;
  onChange: () => void;
  sendUrgentPush: (params: {
    runId: string;
    sessionId?: string;
    entityName: string;
    status: 'failed';
    summary: string;
    urgent: boolean;
  }) => Promise<unknown>;
}) {
  return (ev: {
    scheduleId: string;
    scheduleName: string;
    sessionId?: string;
    reason: string;
    consecutiveBlocks: number;
    autoPausedAt: number;
  }) => {
    deps.notifyInbox();
    deps.onChange();
    void deps
      .sendUrgentPush({
        runId: `schedule-autopause:${ev.scheduleId}:${ev.autoPausedAt}`,
        sessionId: ev.sessionId,
        entityName: ev.scheduleName,
        status: 'failed',
        summary: `Auto-paused after ${ev.consecutiveBlocks} blocked runs (${ev.reason}).`,
        urgent: true,
      })
      .catch(() => {
        // Best-effort push notification on schedule auto-pause.
      });
  };
}

export function createBriefingDeliveredHandler(deps: {
  notifyBriefing: (params: { key: string; botId: string; sessionId: string; title: string; body: string }) => void;
  sendBriefingPush: (params: {
    runId: string;
    sessionId: string;
    entityName: string;
    status: 'succeeded';
    summary: string;
    isProactive: true;
    botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  }) => Promise<unknown>;
}) {
  return (info: {
    botId: string;
    botName: string;
    sessionId: string;
    title: string;
    summary: string;
    botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  }) => {
    if (info.botNotificationLevel === 'muted') return;
    const key = `briefing:${info.botId}:${Date.now()}`;
    deps.notifyBriefing({
      key,
      botId: info.botId,
      sessionId: info.sessionId,
      title: `${info.botName} · ${info.title}`,
      body: info.summary,
    });
    void deps
      .sendBriefingPush({
        runId: key,
        sessionId: info.sessionId,
        entityName: info.botName,
        status: 'succeeded',
        summary: `${info.title}: ${info.summary}`.slice(0, 180),
        isProactive: true,
        botNotificationLevel: info.botNotificationLevel,
      })
      .catch(() => {
        // Best-effort briefing push delivery.
      });
  };
}
