import { offlineProjectSession } from '@tidehand/composer-kit';
import type { Href } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Alert, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useShallow } from 'zustand/react/shallow';
import { mobileToast } from '../../components/toast';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useChatStore, useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';
import { ACTIVE_RUN_STATUSES } from '../runs/runHistoryStore';
import type { MobileProjectConversationSummary } from './projectClient';
import {
  buildMobileProjectNoteFileName,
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
  interaction?: string;
  language: MobileLanguage;
  allConvs: readonly MobileProjectConversationSummary[];
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeSessionId?: string;
  canEditFiles?: boolean;
  inboxDir?: string;
  setActiveSessionId: (id: string | undefined) => void;
  onFocusChatView: () => void;
  onOpenFile?: (relPath: string) => void;
  onPushRoute?: (href: Href) => void;
  refreshMetadata: () => Promise<void>;
  refreshDir?: () => Promise<void>;
}) {
  const {
    projectId,
    language,
    allConvs,
    activeEntity,
    activeSessionId,
    canEditFiles,
    inboxDir,
    setActiveSessionId,
    onFocusChatView,
    onOpenFile,
    onPushRoute,
    refreshMetadata,
    refreshDir,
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
    markConversationRead,
    setGroupSessionPinned,
    renameGroupSession,
    archiveGroupSession,
    restoreGroupSession,
    deleteGroupSession,
    markGroupSessionRead,
    createProjectEntry,
    listProjectConversations,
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

  const online = useHostSessionStore((s) => s.connectionState.kind === 'online' || s.demoMode);
  const enrichedConvs = useMemo(
    () =>
      !online
        ? allConvs.map(offlineProjectSession)
        : enrichProjectConversationsFromLocalStores(allConvs, {
            conversationsByBot,
            groupSessionsByChat,
            activeRunsBySession,
            activeRunsByGroupSession,
            queuedBySession,
          }),
    [
      online,
      activeRunsByGroupSession,
      activeRunsBySession,
      allConvs,
      conversationsByBot,
      groupSessionsByChat,
      queuedBySession,
    ],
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
  const creationScope = useRef(0);
  useEffect(
    () => () => {
      creationScope.current++;
    },
    [projectId, activeEntity?.id, activeEntity?.kind, effectiveSessionId, params.interaction],
  );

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

    const generation = creationScope.current;
    const origin = useHostSessionStore.getState();
    const current = () => {
      const host = useHostSessionStore.getState();
      return (
        creationScope.current === generation &&
        host.activeHost === origin.activeHost &&
        host.effectiveAcl === origin.effectiveAcl
      );
    };
    creatingSessionRef.current = true;
    try {
      const created =
        activeEntity.kind === 'bot'
          ? await createBotConversation(activeEntity.id, undefined, projectId ? { projectId } : undefined)
          : await createGroupSession(activeEntity.id, undefined, projectId ? { projectId } : undefined);
      if (!current()) return;
      if (created?.id) {
        setActiveSessionId(created.id);
        onFocusChatView();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      void refreshMetadata();
      return created?.id;
    } catch (err) {
      if (!current()) return;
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

  const handleRestoreConversation = useCallback(
    async (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => {
      if (conv.kind === 'bot') {
        await restoreConversation(conv.entityId, conv.sessionId);
      } else {
        await restoreGroupSession(conv.entityId, conv.sessionId);
      }
      if (!options?.suppressToast) {
        mobileToast.success(tMobile(language, 'mobile.projects.convRestoredToast'));
      }
      await refreshMetadata();
    },
    [language, refreshMetadata, restoreConversation, restoreGroupSession],
  );

  const handleArchiveConversation = useCallback(
    async (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => {
      if (conv.kind === 'bot') {
        await archiveBotConversation(conv.entityId, conv.sessionId, conv.version);
      } else {
        await archiveGroupSession(conv.entityId, conv.sessionId);
      }
      if (conv.sessionId === effectiveSessionId) {
        setActiveSessionId(resolveFallbackProjectSessionAfterRemoval(enrichedConvs, conv));
      }
      await refreshMetadata();
      if (!options?.suppressToast) {
        mobileToast.info(tMobile(language, 'mobile.projects.convArchivedToast'), {
          id: `mobile-proj-archive:${conv.sessionId}`,
          duration: 5000,
          action: {
            label: tMobile(language, 'common.action.undo'),
            accent: true,
            onPress: () => {
              void handleRestoreConversation({ ...conv, archived: true }).catch((err) => {
                mobileToast.error(formatRemoteErrorMessage(err, language));
              });
            },
          },
        });
      }
    },
    [
      archiveBotConversation,
      archiveGroupSession,
      effectiveSessionId,
      enrichedConvs,
      handleRestoreConversation,
      language,
      refreshMetadata,
      setActiveSessionId,
    ],
  );

  const handleMarkConversationRead = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      if (conv.kind === 'bot') {
        await markConversationRead(conv.entityId, conv.sessionId);
      } else {
        await markGroupSessionRead(conv.entityId, conv.sessionId);
      }
      await refreshMetadata();
    },
    [markConversationRead, markGroupSessionRead, refreshMetadata],
  );

  const handleSaveConversationToNote = useCallback(
    async (
      conv: MobileProjectConversationSummary,
      options?: { suppressToast?: boolean },
    ): Promise<string | undefined> => {
      if (conv.kind !== 'bot' || !projectId || !canEditFiles) return undefined;
      const exported = await exportConversationMarkdown(conv.entityId, conv.sessionId);
      if (!exported?.markdown) return undefined;
      const now = new Date();
      const baseName = buildMobileProjectNoteFileName(conv.title || conv.entityName, now);
      const timeSuffix = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
      const targetDir = inboxDir ?? '';
      const attempt = (parentRelDir: string, name: string) =>
        createProjectEntry({
          projectId,
          parentRelDir,
          name,
          kind: 'md',
          initialContent: exported.markdown,
        });

      let created: { relPath: string };
      try {
        created = await attempt(targetDir, baseName);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        const code = (firstErr as { code?: string })?.code ?? '';
        if (code === 'FILE_ALREADY_EXISTS' || msg.includes('FILE_ALREADY_EXISTS')) {
          created = await attempt(
            targetDir,
            buildMobileProjectNoteFileName(conv.title || conv.entityName, now, timeSuffix),
          );
        } else if (targetDir && (code === 'FILE_NOT_FOUND' || msg.includes('FILE_NOT_FOUND'))) {
          try {
            created = await attempt('', baseName);
          } catch (rootErr) {
            const rootMsg = rootErr instanceof Error ? rootErr.message : String(rootErr);
            const rootCode = (rootErr as { code?: string })?.code ?? '';
            if (rootCode === 'FILE_ALREADY_EXISTS' || rootMsg.includes('FILE_ALREADY_EXISTS')) {
              created = await attempt(
                '',
                buildMobileProjectNoteFileName(conv.title || conv.entityName, now, timeSuffix),
              );
            } else {
              throw rootErr;
            }
          }
        } else {
          throw firstErr;
        }
      }
      await refreshDir?.();
      if (!options?.suppressToast) {
        mobileToast.success(tMobile(language, 'mobile.projects.convSavedToNote', { path: created.relPath }), {
          duration: 4500,
          action: onOpenFile
            ? {
                label: tMobile(language, 'common.action.open'),
                accent: true,
                onPress: () => onOpenFile(created.relPath),
              }
            : undefined,
        });
      }
      return created.relPath;
    },
    [
      canEditFiles,
      createProjectEntry,
      exportConversationMarkdown,
      inboxDir,
      language,
      onOpenFile,
      projectId,
      refreshDir,
    ],
  );

  const handleOpenInFullPage = useCallback(
    (conv: MobileProjectConversationSummary) => {
      if (!onPushRoute) return;
      if (conv.kind === 'bot') {
        onPushRoute(
          `/bots/${encodeURIComponent(conv.entityId)}?sessionId=${encodeURIComponent(conv.sessionId)}` as Href,
        );
      } else {
        onPushRoute(
          `/groups/${encodeURIComponent(conv.entityId)}?sessionId=${encodeURIComponent(conv.sessionId)}` as Href,
        );
      }
    },
    [onPushRoute],
  );

  const handleCleanupEmptyConversations = useCallback(
    async (targets: readonly MobileProjectConversationSummary[], options?: { suppressToast?: boolean }) => {
      let removed = 0;
      let failed = 0;
      let firstError: unknown;
      for (const conv of targets) {
        try {
          if (conv.kind === 'bot') {
            await deleteConversation(conv.entityId, conv.sessionId);
          } else {
            await deleteGroupSession(conv.entityId, conv.sessionId);
          }
          removed += 1;
        } catch (err) {
          failed += 1;
          if (firstError === undefined) firstError = err;
        }
      }
      await refreshMetadata();
      if (removed > 0) {
        if (!options?.suppressToast) {
          mobileToast.success(tMobile(language, 'mobile.projects.convCleanupEmptyDone', { count: removed }));
        }
        return { removed, failed };
      }
      if (failed > 0) {
        if (!options?.suppressToast) {
          mobileToast.error(formatRemoteErrorMessage(firstError, language));
        }
        throw firstError;
      }
      return { removed, failed };
    },
    [deleteConversation, deleteGroupSession, language, refreshMetadata],
  );

  const handleSearchProjectConversations = useCallback(
    async (searchQuery: string): Promise<MobileProjectConversationSummary[]> => {
      if (!projectId || !searchQuery.trim()) return [];
      const rows = await listProjectConversations({
        projectId,
        query: searchQuery.trim(),
        includeArchived: true,
        limit: 120,
      });
      return enrichProjectConversationsFromLocalStores(rows, {
        conversationsByBot: useChatStore.getState().conversationsByBot,
        groupSessionsByChat: useChatStore.getState().groupSessionsByChat,
        activeRunsBySession: useRunStreamStore.getState().activeRunsBySession,
        activeRunsByGroupSession: useRunStreamStore.getState().activeRunsByGroupSession,
        queuedBySession: useChatStore.getState().queuedBySession,
      });
    },
    [listProjectConversations, projectId],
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
    handleMarkConversationRead,
    handleSaveConversationToNote,
    handleOpenInFullPage,
    handleCleanupEmptyConversations,
    handleSearchProjectConversations: online ? handleSearchProjectConversations : undefined,
  };
}
