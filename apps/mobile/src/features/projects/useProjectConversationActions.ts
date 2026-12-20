import { useCallback, useMemo, useRef } from 'react';
import { Alert, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useShallow } from 'zustand/react/shallow';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useChatStore, useRunStreamStore } from '../../stores/remoteStores';
import { ACTIVE_RUN_STATUSES } from '../runs/runHistoryStore';
import type { MobileProjectConversationSummary } from './projectClient';
import {
  enrichProjectConversationsFromLocalStores,
  isSessionEmptyForCreation,
  resolveDefaultProjectSessionId,
  resolveFallbackProjectSessionAfterRemoval,
} from './projectConversationHelpers';

/**
 * Encapsulates project conversation enrichment, default session resolution,
 * empty-session creation guard (with toast feedback), and row-level session
 * management actions (stop, pin, rename, compact, export, archive, restore, delete).
 */
export function useProjectConversationActions(params: {
  projectId?: string;
  language: MobileLanguage;
  allConvs: readonly MobileProjectConversationSummary[];
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeSessionId?: string;
  setActiveSessionId: (id: string | undefined) => void;
  onFocusChatView: () => void;
  refreshMetadata: () => Promise<void>;
}) {
  const {
    projectId,
    language,
    allConvs,
    activeEntity,
    activeSessionId,
    setActiveSessionId,
    onFocusChatView,
    refreshMetadata,
  } = params;

  const {
    createBotConversation,
    createGroupSession,
    listRuns,
    cancelRun,
    setConversationPinned,
    renameBotConversation,
    compactConversation,
    exportConversationMarkdown,
    archiveBotConversation,
    restoreConversation,
    deleteConversation,
    setGroupSessionPinned,
    renameGroupSession,
    archiveGroupSession,
    restoreGroupSession,
    deleteGroupSession,
  } = useRemoteActions();

  const { conversationsByBot, groupSessionsByChat, queuedBySession } = useChatStore(
    useShallow((s) => ({
      conversationsByBot: s.conversationsByBot,
      groupSessionsByChat: s.groupSessionsByChat,
      queuedBySession: s.queuedBySession,
    })),
  );
  const { activeRunsBySession, activeRunsByGroupSession } = useRunStreamStore(
    useShallow((s) => ({
      activeRunsBySession: s.activeRunsBySession,
      activeRunsByGroupSession: s.activeRunsByGroupSession,
    })),
  );

  const enrichedConvs = useMemo(
    () =>
      enrichProjectConversationsFromLocalStores(allConvs, {
        conversationsByBot,
        groupSessionsByChat,
        activeRunsBySession,
        activeRunsByGroupSession,
        queuedBySession,
      }),
    [activeRunsByGroupSession, activeRunsBySession, allConvs, conversationsByBot, groupSessionsByChat, queuedBySession],
  );

  const effectiveSessionId = useMemo(
    () => activeSessionId ?? resolveDefaultProjectSessionId(enrichedConvs, activeEntity),
    [activeEntity, activeSessionId, enrichedConvs],
  );

  const currentConvMeta = useMemo(
    () => enrichedConvs.find((c) => c.sessionId === effectiveSessionId),
    [effectiveSessionId, enrichedConvs],
  );

  const creatingSessionRef = useRef(false);

  const handleCreateFreshSession = useCallback(async () => {
    if (!activeEntity || creatingSessionRef.current) return;
    const chatState = useChatStore.getState();
    const runState = useRunStreamStore.getState();
    const loadedMessages = effectiveSessionId
      ? activeEntity.kind === 'bot'
        ? chatState.messagesBySession[effectiveSessionId]
        : chatState.groupMessagesBySession[effectiveSessionId]
      : undefined;
    const hasActiveRun = effectiveSessionId
      ? activeEntity.kind === 'bot'
        ? Boolean(runState.activeRunsBySession[effectiveSessionId])
        : (runState.activeRunsByGroupSession[effectiveSessionId]?.length ?? 0) > 0
      : false;
    const queuedCount =
      effectiveSessionId && activeEntity.kind === 'bot'
        ? (chatState.queuedBySession[effectiveSessionId]?.length ?? 0)
        : 0;

    if (
      isSessionEmptyForCreation({
        sessionId: effectiveSessionId,
        archived: currentConvMeta?.archived,
        purpose: currentConvMeta?.purpose,
        sessionMetaMissing: Boolean(effectiveSessionId && !currentConvMeta),
        loadedMessageCount: loadedMessages?.length,
        knownMessageCount: currentConvMeta?.messageCount,
        hasActiveRun,
        queuedCount,
      })
    ) {
      onFocusChatView();
      void Haptics.selectionAsync().catch(() => {});
      mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return;
    }

    creatingSessionRef.current = true;
    try {
      const created =
        activeEntity.kind === 'bot'
          ? await createBotConversation(activeEntity.id, undefined, projectId ? { projectId } : undefined)
          : await createGroupSession(activeEntity.id, undefined, projectId ? { projectId } : undefined);
      if (created?.id) {
        setActiveSessionId(created.id);
        onFocusChatView();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      void refreshMetadata();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    } finally {
      creatingSessionRef.current = false;
    }
  }, [
    activeEntity,
    createBotConversation,
    createGroupSession,
    currentConvMeta,
    effectiveSessionId,
    language,
    onFocusChatView,
    projectId,
    refreshMetadata,
    setActiveSessionId,
  ]);

  const handleStopConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      const runState = useRunStreamStore.getState();
      const targetRunIds = new Set<string>();
      if (conv.kind === 'bot') {
        const stream = runState.activeRunsBySession[conv.sessionId];
        if (stream?.runId) targetRunIds.add(stream.runId);
      } else {
        for (const entry of runState.activeRunsByGroupSession[conv.sessionId] ?? []) {
          if (entry.stream.runId) targetRunIds.add(entry.stream.runId);
        }
      }
      // Fallback for runs started from Desktop or another device that are not subscribed in local stream state.
      if (targetRunIds.size === 0) {
        const listed = await listRuns(
          conv.kind === 'bot'
            ? { botId: conv.entityId, sessionId: conv.sessionId, limit: 10 }
            : { groupChatId: conv.entityId, groupSessionId: conv.sessionId, limit: 10 },
        ).catch(() => []);
        for (const run of listed) {
          if (ACTIVE_RUN_STATUSES.has(run.status)) targetRunIds.add(run.id);
        }
      }
      for (const runId of targetRunIds) {
        await cancelRun(runId).catch(() => {});
      }
      await refreshMetadata();
    },
    [cancelRun, listRuns, refreshMetadata],
  );

  const handleTogglePinConversation = useCallback(
    async (conv: MobileProjectConversationSummary, nextPinned: boolean) => {
      if (conv.kind === 'bot') {
        await setConversationPinned(conv.entityId, conv.sessionId, nextPinned);
      } else {
        await setGroupSessionPinned(conv.entityId, conv.sessionId, nextPinned);
      }
      await refreshMetadata();
    },
    [refreshMetadata, setConversationPinned, setGroupSessionPinned],
  );

  const handleRenameConversation = useCallback(
    async (conv: MobileProjectConversationSummary, title: string) => {
      if (conv.kind === 'bot') {
        await renameBotConversation(conv.entityId, conv.sessionId, title);
      } else {
        await renameGroupSession(conv.entityId, conv.sessionId, title);
      }
      await refreshMetadata();
    },
    [refreshMetadata, renameBotConversation, renameGroupSession],
  );

  const handleCompactConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind !== 'bot') return;
      await compactConversation(conv.entityId, conv.sessionId);
      mobileToast.neutral(tMobile(language, 'mobile.bots.contextCompacted'));
      await refreshMetadata();
    },
    [compactConversation, language, refreshMetadata],
  );

  const handleExportConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind !== 'bot') return;
      const exported = await exportConversationMarkdown(conv.entityId, conv.sessionId);
      if (exported?.markdown) {
        await Share.share({ message: exported.markdown, title: exported.fileName }).catch(async () => {
          await Clipboard.setStringAsync(exported.markdown).catch(() => {});
          mobileToast.neutral(tMobile(language, 'mobile.bots.messageCopied'));
        });
      }
    },
    [exportConversationMarkdown, language],
  );

  const handleArchiveConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind === 'bot') {
        await archiveBotConversation(conv.entityId, conv.sessionId);
      } else {
        await archiveGroupSession(conv.entityId, conv.sessionId);
      }
      if (conv.sessionId === effectiveSessionId) {
        setActiveSessionId(resolveFallbackProjectSessionAfterRemoval(enrichedConvs, conv));
      }
      await refreshMetadata();
    },
    [
      archiveBotConversation,
      archiveGroupSession,
      effectiveSessionId,
      enrichedConvs,
      refreshMetadata,
      setActiveSessionId,
    ],
  );

  const handleRestoreConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind === 'bot') {
        await restoreConversation(conv.entityId, conv.sessionId);
      } else {
        await restoreGroupSession(conv.entityId, conv.sessionId);
      }
      await refreshMetadata();
    },
    [refreshMetadata, restoreConversation, restoreGroupSession],
  );

  const handleDeleteConversation = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind === 'bot') {
        await deleteConversation(conv.entityId, conv.sessionId);
      } else {
        await deleteGroupSession(conv.entityId, conv.sessionId);
      }
      if (conv.sessionId === effectiveSessionId) {
        setActiveSessionId(resolveFallbackProjectSessionAfterRemoval(enrichedConvs, conv));
      }
      await refreshMetadata();
    },
    [deleteConversation, deleteGroupSession, effectiveSessionId, enrichedConvs, refreshMetadata, setActiveSessionId],
  );

  return {
    enrichedConvs,
    effectiveSessionId,
    currentConvMeta,
    handleCreateFreshSession,
    handleStopConversation,
    handleTogglePinConversation,
    handleRenameConversation,
    handleCompactConversation,
    handleExportConversation,
    handleArchiveConversation,
    handleRestoreConversation,
    handleDeleteConversation,
  };
}
