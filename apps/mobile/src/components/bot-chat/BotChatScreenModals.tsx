import React, { useMemo, useState } from 'react';
import { Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type { Href } from 'expo-router';
import { goBackGuarded } from '../../features/navigation/safeNavigation';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { BotAttachSheet } from '../../features/bots/BotAttachSheet';
import { requiresAttachSheetDismissBeforePick } from '../../features/media/pickerHelpers';
import { BotMessageActionSheet } from '../../features/bots/BotMessageActionSheet';
import { BotSearchModal } from '../../features/bots/BotSearchModal';
import { BotSideQuestionSheet } from '../../features/bots/BotSideQuestionSheet';
import { buildExcerptSideQuestionPrompt } from '../../features/selection/sanitizeSelectedText';
import type { MobileConversationItem } from '../../features/bots/botChatStore';
import { resolveEffectiveModelSelection } from '../../features/bots/modelSelection';
import { resolveMobileModelPickerSelectionPlan } from '../../features/bots/sessionModelPickerLogic';
import {
  stopMobileSpeechTts,
  toggleMobileSpeakMessage,
  useMobileSpeechTtsStore,
} from '../../features/media/mobileSpeechTts';
import {
  canElevateRemotePrivilege,
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canManageSchedules,
  canEnableWorkspaceSkillTrustOnHost,
  canRegenerateMobileBotSessionTitle,
  canTrustWorkspaceSkillsOnHost,
  formatRemoteErrorMessage,
} from '../../features/security/aclPermissions';
import { tMobile } from '../../i18n';
import { useChatStore, useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import { ArtifactPreviewModal } from '../ArtifactPreviewModal';
import { MobileAmbiguousFileSheet } from '../MobileAmbiguousFileSheet';
import { BotEditorModal } from '../BotEditorModal';
import { BotInspectorModal, RewindPreviewModal, RunDetailInspectModal } from '../BotInspectorModal';
import { ModelPickerModal, SessionSwitcherModal } from '../BotModals';
import { CapabilitiesOverviewModal } from '../CapabilitiesOverviewModal';
import { GroupCreateModal } from '../GroupChatModals';
import { MobileMemoryReceiptSheet } from '../MemoryReadsFooter';
import { EntityPermissionSheet } from '../PermissionPolicyPicker';
import { useModalEverOpened } from '../SafeModal';
import { ScheduleEditorModal } from '../ScheduleEditorModal';
import { UnifiedDiffModal, WorkspaceFilesModal } from '../TurnChangesAndDiff';
import { MobileConversationShareHost } from './MobileConversationShareHost';
import { MobileTextSelectionSheet } from '../selection/MobileTextSelectionSheet';
import type { BotChatScreenModalsProps } from './botChatScreenModalsTypes';

export type { BotChatScreenModalsProps } from './botChatScreenModalsTypes';

export const BotChatScreenModals = React.memo(function BotChatScreenModals(props: BotChatScreenModalsProps) {
  const [showBotPermissionSheet, setShowBotPermissionSheet] = useState(false);
  const [rewindCommitError, setRewindCommitError] = useState<string | null>(null);
  const speakingMessageId = useMobileSpeechTtsStore((s) => (s.status === 'idle' ? null : s.messageId));
  const {
    botId,
    bot,
    bots,
    botGroups,
    activeFlowsForSchedule,
    schedules,
    scheduleDefaultTarget,
    conversations,
    archivedConversations,
    setArchivedConversations,
    resolvedSessionId,
    setSessionId,
    hasDraft,
    setDraft,
    language,
    hostKey,
    isOnline,
    onListSystemSkills,
    onInspectSkill,
    effectiveAcl,
    hostCapabilities,
    ownerAccess,
    canChat,
    canCreateSession,
    canSwitchModel,
    canReadWorkspace,
    canUndoDiff,
    allowEditBot,
    allowCreateSchedule,
    allowWriteMemory,
    allowManageV1,
    isStreaming,
    router,
    inputRef,
    nearBottomRef,
    sessionGuardRef,
    flashNotice,
    queueModalAfterDismiss,
    handleModalDismissed,
    showSessions,
    setShowSessions,
    onSelectSession,
    onCreateSession,
    showModels,
    setShowModels,
    modelCatalog,
    resolvedModelSelection,
    selectedModelKey,
    setSelectedModelKey,
    draftModelOverride,
    setDraftModelOverride,
    onOpenModelPicker,
    showDiffModal,
    setShowDiffModal,
    diffDetail,
    loadingDiff,
    onUndoDiff,
    onReapplyDiff,
    artifactPreview,
    setArtifactPreview,
    actionMenuMsg,
    retainedActionMenuMsg,
    setActionMenuMsg,
    clearRetainedActionMenuMsg,
    onInspectRun,
    showSearchModal,
    setShowSearchModal,
    searchQuery,
    searchResults,
    onSearchQueryChange,
    showWorkspaceFiles,
    setShowWorkspaceFiles,
    onListWorkspaceFiles,
    onReadWorkspaceFile,
    localFilePreview,
    showInspector,
    setShowInspector,
    sessionContextSnap,
    setSessionContextSnap,
    showEditBot,
    setShowEditBot,
    showCapabilities,
    setShowCapabilities,
    capabilitiesInitialTab,
    setCapabilitiesInitialTab,
    showAddSchedule,
    setShowAddSchedule,
    editingSchedule,
    setEditingSchedule,
    sideQuestionAnchor,
    retainedSideQuestionAnchor,
    setSideQuestionAnchor,
    clearRetainedSideQuestionAnchor,
    sideQuestionExcerpt,
    setSideQuestionExcerpt,
    sideQuestionInput,
    setSideQuestionInput,
    sideQuestionAnswer,
    setSideQuestionAnswer,
    sideQuestionBusy,
    setSideQuestionBusy,
    selectionSheetRequest,
    onOpenSelectText,
    onCloseSelectionSheet,
    onQuoteSelectionExcerpt,
    onSideQuestionSelectionExcerpt,
    showCreateGroupFromBot,
    setShowCreateGroupFromBot,
    rewindPreview,
    setRewindPreview,
    committingRewind,
    setCommittingRewind,
    showRunDetail,
    setShowRunDetail,
    loadingRunDetail,
    runDetail,
    showAttachSheet,
    setShowAttachSheet,
    memoryReceiptRequest,
    setMemoryReceiptRequest,
    inspectorInitialTab,
    setInspectorInitialTab,
    locationEnabled,
    onPickAttachment,
    onAttachLocation,
    onOpenComposerShortcut,
  } = props;

  const {
    loadBotConversation,
    listBotConversations,
    renameBotConversation,
    regenerateBotSessionTitle,
    archiveBotConversation,
    setConversationPinned,
    exportConversationMarkdown,
    deleteConversation,
    cancelRun,
    selectBotModel,
    setConversationModelOverride,
    listBotMemory,
    getBotMemory,
    saveBotMemory,
    deleteBotMemory,
    setBotMemoryTier,
    setBotMemoryPinned,
    setBotMemoryExpiry,
    restoreRetiredBotMemory,
    dismissBotMemory,
    revertAutoUpdatedBotMemory,
    ackAutoUpdatedBotMemory,
    curateBotMemoryNow,
    previewUndoMemoryCuration,
    undoMemoryCurationBatch,
    getMemoryReviewSettings,
    saveMemoryReviewSettings,
    listMemoryCandidates,
    applyMemoryCandidate,
    rejectMemoryCandidate,
    listBotFollowUps,
    respondFollowUp,
    ignoreFollowUp,
    closeFollowUp,
    getProactiveConfig,
    listProactiveAuditLogs,
    saveProactiveConfig,
    bootstrapProactive,
    runProactiveCheckNow,
    manageProactiveLoop,
    listBotWaits,
    closeBotWait,
    setBotNotificationLevel,
    listWebhooks,
    getWebhookRelayStatus,
    setWebhookEnabled,
    rotateWebhookUrl,
    getConversationContext,
    compactConversation,
    forkConversation,
    listArchivedConversations,
    restoreConversation,
    previewRewind,
    commitRewind,
    createBot,
    updateBot,
    archiveBot,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
    toggleSchedule,
    askSideQuestion,
    deleteConversationMessage,
    createGroupChatFromBot,
    listMcpServers,
    listMcpOptOuts,
    setMcpServerEnabled,
    bindMcpServerToBot,
    unbindMcpServerFromBot,
    listSkills,
    listSkillsForExecutor,
    setSkillEnabled,
    bindSkillToBot,
    unbindSkillFromBot,
    trustWorkspaceSkills,
  } = useRemoteActions();

  const [modelPickerScope, setModelPickerScope] = useState<'session' | 'bot'>('session');
  const activeConversation = useMemo(
    () => (resolvedSessionId ? conversations.find((c) => c.id === resolvedSessionId) : undefined),
    [conversations, resolvedSessionId],
  );
  const botDefaultSelection = useMemo(
    () =>
      resolveEffectiveModelSelection({
        botSelection: bot?.selection,
        catalog: modelCatalog,
        language,
      }),
    [bot?.selection, language, modelCatalog],
  );
  const isSessionScopedPicker = modelPickerScope === 'session';
  const activeSessionOverride = resolvedSessionId ? activeConversation?.modelOverride : draftModelOverride;
  const canPromoteSessionModel = allowEditBot && allowManageV1 && canSwitchModel;

  const mountSessions = useModalEverOpened(showSessions);
  const mountModels = useModalEverOpened(showModels);
  const mountDiff = useModalEverOpened(showDiffModal);
  const mountArtifact = useModalEverOpened(Boolean(artifactPreview));
  const mountActionSheet = useModalEverOpened(Boolean(actionMenuMsg));
  const mountSearch = useModalEverOpened(showSearchModal);
  const mountWorkspaceFiles = useModalEverOpened(showWorkspaceFiles);
  const mountInspector = useModalEverOpened(showInspector);
  const mountEditBot = useModalEverOpened(showEditBot);
  const mountPermissionSheet = useModalEverOpened(showBotPermissionSheet);
  const mountCapabilities = useModalEverOpened(showCapabilities);
  const mountSchedule = useModalEverOpened(showAddSchedule);
  const mountSideQuestion = useModalEverOpened(Boolean(sideQuestionAnchor));
  const mountTextSelection = useModalEverOpened(Boolean(selectionSheetRequest));
  const mountGroupCreate = useModalEverOpened(showCreateGroupFromBot);
  const mountRewind = useModalEverOpened(Boolean(rewindPreview));
  const mountRunDetail = useModalEverOpened(showRunDetail);
  const mountAttachSheet = useModalEverOpened(showAttachSheet);
  const mountMemoryReceipt = useModalEverOpened(Boolean(memoryReceiptRequest));
  const mountShareHost = useModalEverOpened(
    Boolean(props.shareController?.choiceVisible || props.shareController?.selectMode),
  );

  const sessionsByBot = useChatStore((s) => s.conversationsByBot);
  const allScheduleSessions = useMemo(() => {
    if (!mountSchedule) return [];
    const byId = new Map<string, MobileConversationItem>();
    for (const list of Object.values(sessionsByBot)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) byId.set(item.id, item);
    }
    for (const item of conversations) byId.set(item.id, item);
    return Array.from(byId.values());
  }, [conversations, mountSchedule, sessionsByBot]);

  const projects = useRosterStore((s) => s.projects);
  const projectNamesById = useMemo(
    () => (mountSessions ? new Map(projects.map((p) => [p.id, p.name])) : new Map<string, string>()),
    [mountSessions, projects],
  );

  return (
    <>
      {mountSessions ? (
        <SessionSwitcherModal
          visible={showSessions}
          language={language}
          conversations={conversations}
          archivedConversations={archivedConversations}
          projectNamesById={projectNamesById}
          activeSessionId={resolvedSessionId}
          draftSessionId={hasDraft ? resolvedSessionId : undefined}
          allowCreate={canCreateSession}
          onSelect={onSelectSession}
          onCreateNew={onCreateSession}
          onStop={async (sid) => {
            const runId = useRunStreamStore.getState().activeRunsBySession[sid]?.runId;
            if (runId) await cancelRun(runId);
          }}
          onTogglePin={async (sid, nextPinned) => {
            if (botId) await setConversationPinned(botId, sid, nextPinned);
          }}
          onRename={(sid, title) => (botId ? renameBotConversation(botId, sid, title) : undefined)}
          canRegenerateTitle={(conv) => canRegenerateMobileBotSessionTitle(effectiveAcl, bot?.archived, conv)}
          onRegenerateTitle={async (sid) => {
            if (!botId) return;
            await regenerateBotSessionTitle(botId, sid);
            flashNotice(tMobile(language, 'common.session.titleRegenerated'), 'success');
          }}
          onCompact={async (sid) => {
            if (!botId) return;
            await compactConversation(botId, sid);
            flashNotice(tMobile(language, 'mobile.bots.contextCompacted'));
          }}
          onExport={async (sid) => {
            if (!botId) return;
            const exported = await exportConversationMarkdown(botId, sid);
            if (!exported?.markdown) return;
            await Share.share({ message: exported.markdown, title: exported.fileName }).catch(async () => {
              await Clipboard.setStringAsync(exported.markdown).catch(() => {});
              flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
            });
          }}
          onSaveAsFlow={() => {
            setShowSessions(false);
            setDraft(tMobile(language, 'common.composer.slash.toFlowPrompt'));
          }}
          onArchive={async (sid) => {
            if (!botId) return;
            await archiveBotConversation(botId, sid);
            if (sid === resolvedSessionId) {
              const nextConv = conversations.find((c) => c.id !== sid);
              if (nextConv) {
                onSelectSession(nextConv.id);
              } else {
                sessionGuardRef.current?.beginManualSwitch();
                setSessionId(undefined);
              }
            }
          }}
          onRestore={async (sid) => {
            if (!botId) return;
            await restoreConversation(botId, sid);
            setArchivedConversations((prev) => prev.filter((c) => c.id !== sid));
          }}
          onDelete={async (sid) => {
            if (!botId) return;
            await deleteConversation(botId, sid);
            setArchivedConversations((prev) => prev.filter((c) => c.id !== sid));
            if (sid === resolvedSessionId) {
              const nextConv = conversations.find((c) => c.id !== sid);
              if (nextConv) {
                onSelectSession(nextConv.id);
              } else {
                sessionGuardRef.current?.beginManualSwitch();
                setSessionId(undefined);
              }
            }
          }}
          onClose={() => setShowSessions(false)}
        />
      ) : null}

      {mountModels ? (
        <ModelPickerModal
          visible={showModels}
          title={isSessionScopedPicker ? undefined : tMobile(language, 'mobile.bots.defaultModel')}
          language={language}
          catalog={modelCatalog}
          botSelection={isSessionScopedPicker ? (activeSessionOverride ?? bot?.selection) : bot?.selection}
          resolvedSelection={isSessionScopedPicker ? resolvedModelSelection : botDefaultSelection}
          activeSelectionKey={isSessionScopedPicker ? selectedModelKey : botDefaultSelection.selectionKey}
          defaultSelectionKey={isSessionScopedPicker ? botDefaultSelection.selectionKey : undefined}
          hasOverride={isSessionScopedPicker ? Boolean(activeSessionOverride) : false}
          overrideTagLabel={
            isSessionScopedPicker ? tMobile(language, 'mobile.bots.modelPickerStatusOverride') : undefined
          }
          allowClear={isSessionScopedPicker && Boolean(activeSessionOverride)}
          clearLabel={
            isSessionScopedPicker
              ? tMobile(language, 'mobile.bots.resetToDefaultModel', { defaultModel: botDefaultSelection.label })
              : undefined
          }
          onClear={
            isSessionScopedPicker && activeSessionOverride
              ? () => {
                  setShowModels(false);
                  setModelPickerScope('session');
                  if (botId && resolvedSessionId) {
                    void setConversationModelOverride(botId, resolvedSessionId, null)
                      .then(() => {
                        flashNotice(
                          tMobile(
                            language,
                            isStreaming ? 'mobile.bots.sessionModelResetNextTurn' : 'mobile.bots.sessionModelResetDone',
                          ),
                        );
                        return getConversationContext(botId, resolvedSessionId)
                          .then((snap) => setSessionContextSnap(snap))
                          .catch(() => {
                            // Best-effort context gauge refresh after clearing override.
                          });
                      })
                      .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
                  } else {
                    setDraftModelOverride?.(undefined);
                    flashNotice(tMobile(language, 'mobile.bots.sessionModelResetDone'));
                  }
                }
              : undefined
          }
          promoteLabel={
            isSessionScopedPicker && activeSessionOverride && canPromoteSessionModel
              ? tMobile(language, 'mobile.bots.setAsBotDefault')
              : undefined
          }
          onPromoteToDefault={
            isSessionScopedPicker && activeSessionOverride && canPromoteSessionModel && botId
              ? () => {
                  setShowModels(false);
                  setModelPickerScope('session');
                  void selectBotModel(botId, activeSessionOverride)
                    .then(() => {
                      if (resolvedSessionId) {
                        return setConversationModelOverride(botId, resolvedSessionId, null);
                      }
                      setDraftModelOverride?.(undefined);
                      return undefined;
                    })
                    .then(() => flashNotice(tMobile(language, 'mobile.bots.botDefaultUpdated')))
                    .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
                }
              : undefined
          }
          onSelect={(selection, options) => {
            const scope = modelPickerScope;
            if (!options?.keepOpen) {
              setShowModels(false);
              setModelPickerScope('session');
            }
            const plan = resolveMobileModelPickerSelectionPlan({
              scope,
              botId,
              resolvedSessionId,
              selection,
              botSelection: bot?.selection,
              catalog: modelCatalog,
            });
            if (plan.kind === 'persist_session') {
              setSelectedModelKey(plan.selectionKey);
              const picked = resolveEffectiveModelSelection({
                sessionSelection: plan.selection,
                botSelection: bot?.selection,
                catalog: modelCatalog,
                language,
              });
              return setConversationModelOverride(plan.botId, plan.sessionId, plan.selection)
                .then((updated) => {
                  if (updated === undefined) {
                    setSelectedModelKey(resolvedModelSelection.selectionKey);
                    return false;
                  }
                  if (!updated.modelOverride) {
                    flashNotice(
                      tMobile(
                        language,
                        isStreaming ? 'mobile.bots.sessionModelResetNextTurn' : 'mobile.bots.sessionModelResetDone',
                      ),
                    );
                  } else {
                    flashNotice(
                      tMobile(
                        language,
                        isStreaming ? 'mobile.bots.sessionModelSwitchedNextTurn' : 'mobile.bots.sessionModelSwitched',
                        { model: picked.label },
                      ),
                    );
                  }
                  void getConversationContext(plan.botId, plan.sessionId)
                    .then((snap) => setSessionContextSnap(snap))
                    .catch(() => {
                      // Best-effort context gauge refresh after session model switch.
                    });
                  return true;
                })
                .catch((err) => {
                  setSelectedModelKey(resolvedModelSelection.selectionKey);
                  const code = (err as { code?: string } | null)?.code;
                  if (code === 'REMOTE_ACTION_NOT_ALLOWED' || code === 'UNKNOWN_ACTION') {
                    flashNotice(tMobile(language, 'mobile.bots.sessionModelOverrideUnsupportedHost'));
                  } else {
                    flashNotice(formatRemoteErrorMessage(err, language));
                  }
                  return false;
                });
            }
            if (plan.kind === 'stage_draft') {
              setDraftModelOverride?.(plan.normalizedOverride);
              if (plan.normalizedOverride) {
                setSelectedModelKey(plan.selectionKey);
                const picked = resolveEffectiveModelSelection({
                  sessionSelection: plan.normalizedOverride,
                  botSelection: bot?.selection,
                  catalog: modelCatalog,
                  language,
                });
                flashNotice(tMobile(language, 'mobile.bots.sessionModelSwitched', { model: picked.label }));
              } else {
                setSelectedModelKey(botDefaultSelection.selectionKey);
                flashNotice(tMobile(language, 'mobile.bots.sessionModelResetDone'));
              }
              return true;
            }
            if (plan.kind === 'persist_bot_default') {
              setSelectedModelKey(plan.selectionKey);
              return selectBotModel(plan.botId, plan.selection)
                .then((committed) => {
                  if (committed === false) {
                    setSelectedModelKey(resolvedModelSelection.selectionKey);
                    return false;
                  }
                  return true;
                })
                .catch((err) => {
                  setSelectedModelKey(resolvedModelSelection.selectionKey);
                  flashNotice(formatRemoteErrorMessage(err, language));
                  return false;
                });
            }
            return false;
          }}
          onClose={() => {
            setShowModels(false);
            setModelPickerScope('session');
          }}
        />
      ) : null}

      {mountDiff ? (
        <UnifiedDiffModal
          visible={showDiffModal}
          language={language}
          detail={diffDetail}
          loading={loadingDiff}
          onUndo={onUndoDiff}
          onReapply={canUndoDiff ? onReapplyDiff : undefined}
          onClose={() => setShowDiffModal(false)}
        />
      ) : null}

      {mountArtifact ? (
        <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
      ) : null}

      {/* Secondary message overflow sheet (`More ⋯` from MessageActionBar) */}
      {mountActionSheet ? (
        <BotMessageActionSheet
          visible={Boolean(actionMenuMsg)}
          message={retainedActionMenuMsg}
          language={language}
          canChat={canChat}
          canCreateSession={canCreateSession}
          allowManageV1={allowManageV1}
          isStreaming={isStreaming}
          hasBotAndSession={Boolean(botId && resolvedSessionId)}
          speakingMessageId={speakingMessageId}
          onClose={() => setActionMenuMsg(null)}
          onDismiss={() => {
            clearRetainedActionMenuMsg();
            handleModalDismissed();
          }}
          onSelectText={(msg) => {
            setActionMenuMsg(null);
            if (onOpenSelectText) {
              queueModalAfterDismiss(() => onOpenSelectText(msg));
            }
          }}
          onReadAloud={(msg) => {
            setActionMenuMsg(null);
            const started = toggleMobileSpeakMessage(msg.id, msg.text, {
              targetKind: 'bot',
              entityId: botId,
              entityName: bot?.name,
              sessionId: resolvedSessionId,
            });
            if (!started) {
              flashNotice(tMobile(language, 'mobile.bots.readAloudUnavailable'));
            }
          }}
          onInspectRun={(rid) => {
            setActionMenuMsg(null);
            queueModalAfterDismiss(() => onInspectRun(rid));
          }}
          onForkHere={(mid) => {
            setActionMenuMsg(null);
            if (!botId || !resolvedSessionId) return;
            const guard = sessionGuardRef.current!;
            const seq = guard.beginManualSwitch();
            void forkConversation(botId, resolvedSessionId, mid)
              .then((created) => {
                if (!guard.isCurrent(seq)) return;
                if (created) {
                  setSessionId(created.id);
                  nearBottomRef.current = true;
                  void loadBotConversation(botId, created.id)
                    .then((resolved) => {
                      if (!guard.isCurrent(seq)) return;
                      if (resolved && resolved !== created.id) {
                        setSessionId(resolved);
                      }
                    })
                    .catch(() => {});
                  flashNotice(tMobile(language, 'mobile.bots.forkedIntoNewConversation'));
                }
              })
              .catch((err) => {
                if (!guard.isCurrent(seq)) return;
                flashNotice(formatRemoteErrorMessage(err, language));
              });
          }}
          onAskSideQuestion={(anchor) => {
            setSideQuestionExcerpt?.(null);
            setSideQuestionInput('');
            setSideQuestionAnswer(null);
            setActionMenuMsg(null);
            queueModalAfterDismiss(() => setSideQuestionAnchor(anchor));
          }}
          onRewind={(mid) => {
            setActionMenuMsg(null);
            if (!botId || !resolvedSessionId) return;
            queueModalAfterDismiss(() => {
              void previewRewind(botId, resolvedSessionId, mid)
                .then((preview) => {
                  if (preview) setRewindPreview(preview);
                })
                .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
            });
          }}
          onDeleteMessage={(mid) => {
            setActionMenuMsg(null);
            if (useMobileSpeechTtsStore.getState().messageId === mid) {
              stopMobileSpeechTts();
            }
            if (!botId || !resolvedSessionId) return;
            void deleteConversationMessage(botId, resolvedSessionId, mid)
              .then(() => flashNotice(tMobile(language, 'mobile.bots.messageDeleted')))
              .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
          }}
        />
      ) : null}

      {/* Top-anchored conversation search modal (pageSheet on iOS, centered card on Android tablet) */}
      {mountSearch ? (
        <BotSearchModal
          visible={showSearchModal}
          language={language}
          query={searchQuery}
          results={searchResults}
          onChangeQuery={onSearchQueryChange}
          onSelectSession={onSelectSession}
          onClose={() => setShowSearchModal(false)}
        />
      ) : null}

      {mountWorkspaceFiles ? (
        <WorkspaceFilesModal
          visible={showWorkspaceFiles}
          language={language}
          onListFiles={onListWorkspaceFiles}
          onReadFile={onReadWorkspaceFile}
          onPreviewFile={localFilePreview?.handlePreviewWorkspaceFile}
          onClose={() => setShowWorkspaceFiles(false)}
        />
      ) : null}
      {localFilePreview ? (
        <MobileAmbiguousFileSheet
          state={localFilePreview.ambiguousState}
          language={language}
          onSelect={localFilePreview.handleSelectAmbiguousCandidate}
          onClose={localFilePreview.closeAmbiguous}
        />
      ) : null}

      {mountInspector ? (
        <BotInspectorModal
          visible={showInspector}
          initialTab={inspectorInitialTab}
          language={language}
          bot={bot}
          sessionId={resolvedSessionId}
          resolvedModel={botDefaultSelection}
          initialContext={sessionContextSnap}
          canChat={canChat}
          canSwitchModel={canSwitchModel && allowEditBot}
          canReadWorkspace={Boolean(bot?.hasWorkspace && canReadWorkspace)}
          canStartGroupChat={ownerAccess && bots.length > 1}
          canEditBot={allowEditBot}
          canCreateSchedule={allowCreateSchedule}
          canManageSchedules={canManageSchedules(effectiveAcl)}
          canInspectCapabilities={canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities)}
          canWriteMemory={allowWriteMemory}
          canReviewMemoryCandidates={ownerAccess && allowManageV1}
          archivedConversations={archivedConversations}
          schedules={schedules}
          onLoadContext={getConversationContext}
          onContextUpdated={setSessionContextSnap}
          onCompactContext={compactConversation}
          onRestoreConversation={async (bid, sid, expectedVersion) => {
            await restoreConversation(bid, sid, expectedVersion);
            const refreshed = await listArchivedConversations(bid).catch(() => []);
            setArchivedConversations(refreshed);
          }}
          onLoadMemory={listBotMemory}
          onSaveMemory={saveBotMemory}
          onDeleteMemory={deleteBotMemory}
          memoryLifecycleSupported={hostCapabilities.has('memory-lifecycle-v1')}
          memoryOptOutSupported={hostCapabilities.has('memory-opt-out-v1')}
          onSetMemoryTier={setBotMemoryTier}
          onSetMemoryPinned={setBotMemoryPinned}
          onSetMemoryExpiry={setBotMemoryExpiry}
          onRestoreRetiredMemory={restoreRetiredBotMemory}
          onDismissMemory={dismissBotMemory}
          onRevertAutoUpdate={revertAutoUpdatedBotMemory}
          onAckAutoUpdate={ackAutoUpdatedBotMemory}
          onCurateMemoryNow={curateBotMemoryNow}
          onPreviewUndoCuration={previewUndoMemoryCuration}
          onUndoCurationBatch={undoMemoryCurationBatch}
          onLoadReviewSettings={getMemoryReviewSettings}
          onSaveReviewSettings={saveMemoryReviewSettings}
          onLoadCandidates={listMemoryCandidates}
          onApproveCandidate={applyMemoryCandidate}
          onRejectCandidate={rejectMemoryCandidate}
          onLoadFollowUps={listBotFollowUps}
          onRespondFollowUp={respondFollowUp}
          onIgnoreFollowUp={ignoreFollowUp}
          onCloseFollowUp={closeFollowUp}
          proactiveSupported={Boolean(ownerAccess && hostCapabilities.has('proactive-v1'))}
          proactivePresenceSupported={Boolean(ownerAccess && hostCapabilities.has('proactive-presence-v1'))}
          ownerAccess={ownerAccess}
          webhooksSupported={hostCapabilities.has('webhook-remote-v1')}
          onLoadProactiveConfig={getProactiveConfig}
          onLoadProactiveAuditLogs={listProactiveAuditLogs}
          onSaveProactiveConfig={saveProactiveConfig}
          onBootstrapProactive={bootstrapProactive}
          onRunProactiveCheckNow={runProactiveCheckNow}
          onManageProactiveLoop={manageProactiveLoop}
          onLoadWaits={listBotWaits}
          onCloseWait={closeBotWait}
          onSetBotNotificationLevel={setBotNotificationLevel}
          onLoadWebhooks={listWebhooks}
          onLoadWebhookRelayStatus={getWebhookRelayStatus}
          onToggleWebhookEnabled={setWebhookEnabled}
          onRotateWebhookUrl={rotateWebhookUrl}
          onOpenModelPicker={() =>
            queueModalAfterDismiss(() => {
              setModelPickerScope('bot');
              onOpenModelPicker();
            })
          }
          onOpenWorkspaceFiles={() => queueModalAfterDismiss(() => setShowWorkspaceFiles(true))}
          onOpenCapabilities={() => queueModalAfterDismiss(() => setShowCapabilities(true))}
          onOpenPermissionSheet={() => queueModalAfterDismiss(() => setShowBotPermissionSheet(true))}
          onEditBot={() => queueModalAfterDismiss(() => setShowEditBot(true))}
          onToggleExtendedContext={async (botId, expectedVersion, enabled) => {
            await updateBot(botId, expectedVersion, { allowExtendedContextWindow: enabled });
          }}
          onCreateSchedule={() =>
            queueModalAfterDismiss(() => {
              setEditingSchedule(null);
              setShowAddSchedule(true);
            })
          }
          onToggleSchedule={toggleSchedule}
          onEditSchedule={(rule) =>
            queueModalAfterDismiss(() => {
              setEditingSchedule(rule);
              setShowAddSchedule(true);
            })
          }
          onOpenScheduleDetail={(rule) =>
            queueModalAfterDismiss(() => {
              router.push(`/schedules/${encodeURIComponent(rule.id)}` as Href);
            })
          }
          onViewAllSchedules={() =>
            queueModalAfterDismiss(() => {
              router.push('/schedules?mode=bot' as Href);
            })
          }
          onStartGroupChat={() => queueModalAfterDismiss(() => setShowCreateGroupFromBot(true))}
          onClose={() => setShowInspector(false)}
          onDismiss={handleModalDismissed}
        />
      ) : null}

      {mountEditBot ? (
        <BotEditorModal
          visible={showEditBot}
          language={language}
          mode="edit"
          bot={bot}
          ownerAccess={ownerAccess}
          botGroups={botGroups}
          onSaveCreate={createBot}
          onSaveUpdate={updateBot}
          onArchive={archiveBot}
          onArchived={() => goBackGuarded(router, '/(tabs)/bots' as Href)}
          onClose={() => setShowEditBot(false)}
        />
      ) : null}

      {mountPermissionSheet && bot ? (
        <EntityPermissionSheet
          visible={showBotPermissionSheet}
          language={language}
          entityKind="bot"
          policy={bot.permissionPolicy ?? 'workspace_auto'}
          canElevate={ownerAccess && canElevateRemotePrivilege(effectiveAcl, hostCapabilities)}
          canEdit={ownerAccess && allowEditBot}
          onSave={async (patch) => {
            await updateBot(bot.id, bot.version, {
              permissionPolicy: patch.permissionPolicy,
              ...(patch.confirmedHighRisk ? { confirmedHighRisk: true } : {}),
            });
          }}
          onClose={() => setShowBotPermissionSheet(false)}
        />
      ) : null}

      {mountCapabilities ? (
        <CapabilitiesOverviewModal
          visible={showCapabilities}
          language={language}
          botId={botId}
          botName={bot?.name}
          initialTab={capabilitiesInitialTab}
          canManage={canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities)}
          canTrustWorkspace={canTrustWorkspaceSkillsOnHost(effectiveAcl, hostCapabilities)}
          canEnableWorkspaceTrust={canEnableWorkspaceSkillTrustOnHost(effectiveAcl, hostCapabilities)}
          allowShell={bot ? bot.allowShell !== false : undefined}
          canToggleShell={Boolean(
            bot &&
              ownerAccess &&
              allowEditBot &&
              (bot.allowShell !== false || canElevateRemotePrivilege(effectiveAcl, hostCapabilities)),
          )}
          onToggleShell={
            bot && ownerAccess && allowEditBot
              ? async (next) => {
                  await updateBot(bot.id, bot.version, {
                    allowShell: next,
                    ...(next && bot.allowShell === false ? { confirmedHighRisk: true } : {}),
                  });
                }
              : undefined
          }
          hostKey={hostKey}
          isOnline={isOnline}
          onListMcpServers={listMcpServers}
          onListMcpOptOuts={listMcpOptOuts}
          onSetMcpEnabled={setMcpServerEnabled}
          onBindMcpToBot={bindMcpServerToBot}
          onUnbindMcpFromBot={unbindMcpServerFromBot}
          onListSkills={listSkills}
          onListSystemSkills={onListSystemSkills}
          onListExecutorSkills={listSkillsForExecutor}
          onInspectSkill={onInspectSkill}
          onSetSkillEnabled={setSkillEnabled}
          onBindSkillToBot={bindSkillToBot}
          onUnbindSkillFromBot={unbindSkillFromBot}
          onTrustWorkspaceSkills={trustWorkspaceSkills}
          onClose={() => {
            setShowCapabilities(false);
            setCapabilitiesInitialTab(undefined);
          }}
        />
      ) : null}

      {mountSchedule ? (
        <ScheduleEditorModal
          visible={showAddSchedule}
          language={language}
          rule={editingSchedule}
          bots={bots}
          flows={activeFlowsForSchedule}
          sessions={allScheduleSessions}
          onLoadBotSessions={listBotConversations}
          defaultSessionId={resolvedSessionId}
          defaultTarget={scheduleDefaultTarget}
          onPreview={previewSchedule}
          onSave={saveSchedule}
          onDelete={deleteSchedule}
          onClose={() => {
            setShowAddSchedule(false);
            setEditingSchedule(null);
          }}
        />
      ) : null}

      {mountSideQuestion ? (
        <BotSideQuestionSheet
          visible={Boolean(sideQuestionAnchor)}
          language={language}
          excerpt={sideQuestionExcerpt}
          input={sideQuestionInput}
          busy={sideQuestionBusy}
          answer={sideQuestionAnswer}
          onChangeInput={setSideQuestionInput}
          onSubmit={async (overrideQuestion?: string) => {
            const rawQuestion = (overrideQuestion ?? sideQuestionInput).trim();
            if (!botId || !resolvedSessionId || !rawQuestion) return;
            if (overrideQuestion) {
              setSideQuestionInput(overrideQuestion);
            }
            const prompt = sideQuestionExcerpt?.trim()
              ? buildExcerptSideQuestionPrompt({
                  prefix: tMobile(language, 'mobile.bots.sideQuestionExcerptPrefix'),
                  excerpt: sideQuestionExcerpt,
                  question: rawQuestion,
                })
              : rawQuestion;
            setSideQuestionBusy(true);
            try {
              const res = await askSideQuestion(botId, resolvedSessionId, prompt, retainedSideQuestionAnchor?.id);
              setSideQuestionAnswer(res?.answer ?? '');
            } catch (err) {
              setSideQuestionAnswer(formatRemoteErrorMessage(err, language));
            } finally {
              setSideQuestionBusy(false);
            }
          }}
          onClose={() => {
            setSideQuestionAnchor(null);
            setSideQuestionExcerpt?.(null);
          }}
          onDismiss={() => {
            clearRetainedSideQuestionAnchor();
            handleModalDismissed();
          }}
        />
      ) : null}

      {mountTextSelection ? (
        <MobileTextSelectionSheet
          request={selectionSheetRequest ?? null}
          language={language}
          onClose={() => onCloseSelectionSheet?.()}
          onDismiss={handleModalDismissed}
          onQuoteSelection={onQuoteSelectionExcerpt}
          onSideQuestionSelection={onSideQuestionSelectionExcerpt}
          onNotice={flashNotice}
        />
      ) : null}

      {mountGroupCreate ? (
        <GroupCreateModal
          visible={showCreateGroupFromBot}
          language={language}
          bots={bots}
          botGroups={botGroups}
          sourceBotId={botId}
          sourceSessionId={resolvedSessionId}
          onCreateStandalone={async () => undefined}
          onCreateFromBot={createGroupChatFromBot}
          onCreated={(gc) => router.push(`/groups/${encodeURIComponent(gc.id)}` as never)}
          onClose={() => setShowCreateGroupFromBot(false)}
        />
      ) : null}

      {mountRewind ? (
        <RewindPreviewModal
          preview={rewindPreview}
          language={language}
          committing={committingRewind}
          commitError={rewindCommitError}
          onClearCommitError={() => setRewindCommitError(null)}
          onConfirm={async ({ restoreFiles }) => {
            if (!rewindPreview) return;
            setCommittingRewind(true);
            setRewindCommitError(null);
            try {
              const result = await commitRewind(
                rewindPreview.botId,
                rewindPreview.sessionId,
                rewindPreview.targetMessageId,
                { restoreFiles },
              );
              if (!result) {
                throw new Error('HOST_OFFLINE');
              }
              const removed = result.removedMessageCount ?? rewindPreview.removedMessageCount;
              const reverted = result.revertedFileCount ?? (restoreFiles ? rewindPreview.filesToRevert.length : 0);
              setRewindPreview(null);
              flashNotice(
                reverted > 0
                  ? tMobile(language, 'mobile.bots.rewoundChatAndFilesToast', { messages: removed, files: reverted })
                  : tMobile(language, 'mobile.bots.rewoundChatOnlyToast', { messages: removed }),
              );
            } catch (err) {
              setRewindCommitError(formatRemoteErrorMessage(err, language));
            } finally {
              setCommittingRewind(false);
            }
          }}
          onClose={() => {
            setRewindCommitError(null);
            setRewindPreview(null);
          }}
        />
      ) : null}

      {mountRunDetail ? (
        <RunDetailInspectModal
          visible={showRunDetail}
          loading={loadingRunDetail}
          detail={runDetail}
          language={language}
          onClose={() => setShowRunDetail(false)}
        />
      ) : null}

      {mountAttachSheet ? (
        <BotAttachSheet
          visible={showAttachSheet}
          language={language}
          locationEnabled={locationEnabled}
          onNewConversation={canCreateSession ? onCreateSession : undefined}
          onClose={() => setShowAttachSheet(false)}
          onDismiss={handleModalDismissed}
          onPickAttachment={(kind) => {
            setShowAttachSheet(false);
            if (requiresAttachSheetDismissBeforePick(kind)) {
              queueModalAfterDismiss(() => onPickAttachment(kind));
            } else {
              onPickAttachment(kind);
            }
          }}
          onAttachLocation={onAttachLocation}
          onTriggerSlash={
            onOpenComposerShortcut
              ? () =>
                  queueModalAfterDismiss(() => {
                    const res = onOpenComposerShortcut('slash');
                    if (res.opened && !res.synthetic) inputRef.current?.focus();
                  })
              : undefined
          }
          onTriggerMention={
            onOpenComposerShortcut
              ? () =>
                  queueModalAfterDismiss(() => {
                    const res = onOpenComposerShortcut('mention');
                    if (res.opened) inputRef.current?.focus();
                  })
              : undefined
          }
        />
      ) : null}

      {mountMemoryReceipt ? (
        <MobileMemoryReceiptSheet
          request={memoryReceiptRequest ?? null}
          language={language}
          canManage={allowWriteMemory}
          memoryLifecycleSupported={hostCapabilities.has('memory-lifecycle-v1')}
          onClose={() => setMemoryReceiptRequest?.(null)}
          onDismiss={handleModalDismissed}
          onGetMemory={getBotMemory}
          onSaveMemory={saveBotMemory}
          onDeleteMemory={deleteBotMemory}
          onOpenMemoryTab={() => {
            setInspectorInitialTab?.('memory');
            setShowInspector(true);
          }}
          onNotice={flashNotice}
        />
      ) : null}

      {mountShareHost && props.shareController ? (
        <MobileConversationShareHost
          controller={props.shareController}
          language={language}
          onResolveImageUri={props.onResolveImageUri}
        />
      ) : null}
    </>
  );
});
