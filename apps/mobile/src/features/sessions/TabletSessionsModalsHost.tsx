import React, { useCallback, useMemo, useRef } from 'react';
import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { mobileToast } from '../../components/toast/toastStore';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { tMobile } from '../../i18n';
import { useHostSessionStore, useRosterStore } from '../../stores/remoteStores';
import { MobileNewSessionSheet, MobileSessionActionSheet, MobileSessionsFilterSheet } from './MobileSessionsSheets';
import { useSessionsPrefsStore } from './sessionsPrefsStore';

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

/**
 * Permanently mounted Sessions Hub modal host rendered inside `TabletShellModals`
 * so iPad drawer dismissals, sidebar collapses, and Split View transitions never
 * unmount animating sheets.
 */
export const TabletSessionsModalsHost = React.memo(function TabletSessionsModalsHost(props: {
  showFilter: boolean;
  showNewSession: boolean;
  actionSession: UnifiedSessionItemDto | null;
  activeSessionId?: string | null;
  onCloseFilter: () => void;
  onCloseNewSession: () => void;
  onCloseActionSession: () => void;
  onSelectSession: (item: UnifiedSessionItemDto) => void;
  onClearDeletedSession: () => void;
  onCloseDrawer: () => void;
}) {
  const {
    showFilter,
    showNewSession,
    actionSession,
    activeSessionId,
    onCloseFilter,
    onCloseNewSession,
    onCloseActionSession,
    onSelectSession,
    onClearDeletedSession,
    onCloseDrawer,
  } = props;

  const { language, connectionState, effectiveAcl } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
    })),
  );
  const { bots, groupChats } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      groupChats: s.groupChats,
    })),
  );
  const {
    statusFilter,
    groupBy,
    density,
    includeAutomation,
    latestOverviewItems,
    setStatusFilter,
    setGroupBy,
    setDensity,
    setIncludeAutomation,
    bumpRefreshNonce,
  } = useSessionsPrefsStore(
    useShallow((s) => ({
      statusFilter: s.statusFilter,
      groupBy: s.groupBy,
      density: s.density,
      includeAutomation: s.includeAutomation,
      latestOverviewItems: s.latestOverviewItems,
      setStatusFilter: s.setStatusFilter,
      setGroupBy: s.setGroupBy,
      setDensity: s.setDensity,
      setIncludeAutomation: s.setIncludeAutomation,
      bumpRefreshNonce: s.bumpRefreshNonce,
    })),
  );
  const {
    createBotConversation,
    createGroupSession,
    setConversationPinned,
    setGroupSessionPinned,
    markConversationRead,
    markGroupSessionRead,
    renameBotConversation,
    renameGroupSession,
    regenerateBotSessionTitle,
    regenerateGroupSessionTitle,
    archiveBotConversation,
    archiveGroupSession,
    restoreConversation,
    restoreGroupSession,
    deleteConversation,
    deleteGroupSession,
    listRuns,
    cancelRun,
  } = useRemoteActions();

  const creatingRef = useRef(false);
  const isOnline = connectionState.kind === 'online';

  const canWriteSessionEntity = useCallback(
    (item: Pick<UnifiedSessionItemDto, 'kind' | 'entityId'>): boolean => {
      if (!effectiveAcl || effectiveAcl.isOwner) return true;
      if (item.kind === 'bot') {
        const mode = effectiveAcl.botModes?.[item.entityId];
        return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
      }
      const gMode = effectiveAcl.groupModes?.[item.entityId];
      return gMode === 'chat_isolated' || gMode === 'chat_shared';
    },
    [effectiveAcl],
  );

  const writableBots = useMemo(
    () => bots.filter((b) => !b.archived && canWriteSessionEntity({ kind: 'bot', entityId: b.id })),
    [bots, canWriteSessionEntity],
  );
  const writableGroups = useMemo(
    () => groupChats.filter((g) => !g.archived && canWriteSessionEntity({ kind: 'group', entityId: g.id })),
    [canWriteSessionEntity, groupChats],
  );

  const handleCreateSession = useCallback(
    async (target: { kind: 'bot' | 'group'; entityId: string }) => {
      if (creatingRef.current) return;
      const existingEmpty = latestOverviewItems.find(
        (item) =>
          !item.archived &&
          !item.projectId &&
          item.purpose === 'chat' &&
          item.kind === target.kind &&
          item.entityId === target.entityId &&
          item.turnCount === 0 &&
          item.runtimeSummary.state === 'idle',
      );
      if (existingEmpty) {
        mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
        onSelectSession(existingEmpty);
        onCloseDrawer();
        return;
      }

      if (!isOnline) {
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
        return;
      }
      creatingRef.current = true;
      try {
        if (target.kind === 'bot') {
          const created = await createBotConversation(target.entityId);
          if (!created) return;
          bumpRefreshNonce();
          onSelectSession({
            sessionId: created.id,
            kind: 'bot',
            entityId: target.entityId,
            entityName: '',
            title: created.title ?? '',
            purpose: 'chat',
            pinned: false,
            archived: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            turnCount: 0,
            runtimeSummary: { state: 'idle', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
          });
          onCloseDrawer();
          return;
        }
        const created = await createGroupSession(target.entityId);
        if (!created) return;
        bumpRefreshNonce();
        onSelectSession({
          sessionId: created.id,
          kind: 'group',
          entityId: target.entityId,
          entityName: '',
          title: created.title ?? '',
          purpose: 'chat',
          pinned: false,
          archived: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          turnCount: 0,
          runtimeSummary: { state: 'idle', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
        });
        onCloseDrawer();
      } catch {
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      } finally {
        creatingRef.current = false;
      }
    },
    [
      bumpRefreshNonce,
      createBotConversation,
      createGroupSession,
      isOnline,
      language,
      latestOverviewItems,
      onCloseDrawer,
      onSelectSession,
    ],
  );

  return (
    <>
      <MobileSessionsFilterSheet
        visible={showFilter}
        language={language}
        statusFilter={statusFilter}
        groupBy={groupBy}
        density={density}
        includeAutomation={includeAutomation}
        onSelectStatusFilter={setStatusFilter}
        onSelectGroupBy={setGroupBy}
        onToggleDensity={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
        onToggleAutomation={() => setIncludeAutomation(!includeAutomation)}
        onClose={onCloseFilter}
      />

      <MobileNewSessionSheet
        visible={showNewSession}
        language={language}
        bots={writableBots}
        groupChats={writableGroups}
        onCreate={(target) => void handleCreateSession(target)}
        onClose={onCloseNewSession}
      />

      <MobileSessionActionSheet
        item={actionSession}
        language={language}
        canWrite={actionSession ? canWriteSessionEntity(actionSession) : false}
        onClose={onCloseActionSession}
        onStop={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              const runs = await listRuns(item.kind === 'bot' ? { botId: item.entityId, limit: 20 } : { limit: 30 });
              const active = runs.find((run) => {
                if (TERMINAL_RUN_STATUSES.has(run.status)) return false;
                const target = run.request?.target;
                return item.kind === 'bot'
                  ? target?.sessionId === item.sessionId
                  : (target?.groupSessionId ?? target?.sessionId) === item.sessionId;
              });
              if (!active) return;
              await cancelRun(active.id);
              bumpRefreshNonce();
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onTogglePin={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              if (item.kind === 'bot') await setConversationPinned(item.entityId, item.sessionId, !item.pinned);
              else await setGroupSessionPinned(item.entityId, item.sessionId, !item.pinned);
              bumpRefreshNonce();
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onRename={async (item, nextTitle) => {
          if (!isOnline) throw new Error('offline');
          if (item.kind === 'bot') await renameBotConversation(item.entityId, item.sessionId, nextTitle);
          else await renameGroupSession(item.entityId, item.sessionId, nextTitle);
          bumpRefreshNonce();
        }}
        onRegenerateTitle={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              if (item.kind === 'bot') await regenerateBotSessionTitle(item.entityId, item.sessionId);
              else await regenerateGroupSessionTitle(item.entityId, item.sessionId);
              bumpRefreshNonce();
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onMarkRead={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              if (item.kind === 'bot') await markConversationRead(item.entityId, item.sessionId);
              else await markGroupSessionRead(item.entityId, item.sessionId);
              bumpRefreshNonce();
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onOpenInProject={(item) => {
          if (!item.projectId) return;
          onSelectSession(item);
          onCloseDrawer();
        }}
        onArchive={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              if (item.kind === 'bot') await archiveBotConversation(item.entityId, item.sessionId, item.version);
              else await archiveGroupSession(item.entityId, item.sessionId);
              bumpRefreshNonce();
              const nextVersion = typeof item.version === 'number' ? item.version + 1 : undefined;
              mobileToast.info(tMobile(language, 'mobile.sessions.archivedToast'), {
                id: `sessions-archive:${item.sessionId}`,
                action: {
                  label: tMobile(language, 'mobile.sessions.undo'),
                  accent: true,
                  onPress: () => {
                    void (async () => {
                      try {
                        if (item.kind === 'bot') await restoreConversation(item.entityId, item.sessionId, nextVersion);
                        else await restoreGroupSession(item.entityId, item.sessionId);
                        bumpRefreshNonce();
                      } catch {
                        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
                      }
                    })();
                  },
                },
              });
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onRestore={(item) => {
          if (!isOnline) {
            mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            return;
          }
          void (async () => {
            try {
              if (item.kind === 'bot') await restoreConversation(item.entityId, item.sessionId, item.version);
              else await restoreGroupSession(item.entityId, item.sessionId);
              bumpRefreshNonce();
            } catch {
              mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
            }
          })();
        }}
        onDelete={async (item) => {
          if (!isOnline) throw new Error('offline');
          if (item.kind === 'bot') await deleteConversation(item.entityId, item.sessionId);
          else await deleteGroupSession(item.entityId, item.sessionId);
          bumpRefreshNonce();
          if (activeSessionId && activeSessionId === item.sessionId) {
            onClearDeletedSession();
          }
        }}
      />
    </>
  );
});
