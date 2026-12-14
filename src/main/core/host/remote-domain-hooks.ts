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
