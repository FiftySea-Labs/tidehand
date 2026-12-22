import { useMemo, useState } from 'react';
import type React from 'react';
import { Share, type TextInput } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type { Href, Router } from 'expo-router';
import type { EffectiveAclView, MobileLocationPrecision } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { BotAttachSheet } from '../../features/bots/BotAttachSheet';
import { requiresAttachSheetDismissBeforePick } from '../../features/media/pickerHelpers';
import type { MobileToastTone } from '../toast';
import { BotMessageActionSheet } from '../../features/bots/BotMessageActionSheet';
import { BotSearchModal } from '../../features/bots/BotSearchModal';
import { BotSideQuestionSheet } from '../../features/bots/BotSideQuestionSheet';
import { buildExcerptSideQuestionPrompt } from '../../features/selection/sanitizeSelectedText';
import type {
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import type { MobileConversationShareController } from '../../features/bots/useMobileConversationShare';
import type {
  MobileRewindPreview,
  MobileRunInspectDetail,
  MobileSessionContextSnapshot,
} from '../../features/bots/controlAndInsightsStore';
import { resolveEffectiveModelSelection, type ResolvedMobileModelSelection } from '../../features/bots/modelSelection';
import { resolveMobileModelPickerSelectionPlan } from '../../features/bots/sessionModelPickerLogic';
import type { SessionSwitchGuard } from '../../features/bots/sessionSwitchGuard';
import type { MobileTurnChangeSetDetail, MobileWorkspaceFileEntry } from '../../features/files/diffAndFilesStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../../features/flows/flowStore';
import type { MobileBotGroup } from '../../features/groups/groupChatStore';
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
import type { MobileLanguage } from '../../i18n';
import { tMobile } from '../../i18n';
import { useChatStore, useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from '../ArtifactPreviewModal';
import { BotEditorModal } from '../BotEditorModal';
import { BotInspectorModal, RewindPreviewModal, RunDetailInspectModal } from '../BotInspectorModal';
import { ModelPickerModal, SessionSwitcherModal } from '../BotModals';
import { CapabilitiesOverviewModal } from '../CapabilitiesOverviewModal';
import { GroupCreateModal } from '../GroupChatModals';
import { MobileMemoryReceiptSheet, type MobileMemoryReceiptSheetRequest } from '../MemoryReadsFooter';
import { EntityPermissionSheet } from '../PermissionPolicyPicker';
import { ScheduleEditorModal } from '../ScheduleEditorModal';
import { UnifiedDiffModal, WorkspaceFilesModal } from '../TurnChangesAndDiff';
import { MobileConversationShareHost } from './MobileConversationShareHost';
import { MobileTextSelectionSheet, type MobileTextSelectionRequest } from '../selection/MobileTextSelectionSheet';

export interface BotChatScreenModalsProps {
  botId: string | undefined;
  bot: MobileBotSummary | undefined;
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  activeFlowsForSchedule: MobileFlowSummary[];
  schedules: MobileScheduleSummary[];
  scheduleDefaultTarget: { mode: 'bot'; targetId: string } | undefined;
  conversations: readonly MobileConversationItem[];
  archivedConversations: MobileConversationItem[];
  setArchivedConversations: React.Dispatch<React.SetStateAction<MobileConversationItem[]>>;
  resolvedSessionId: string | undefined;
  setSessionId: React.Dispatch<React.SetStateAction<string | undefined>>;
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  language: MobileLanguage;
  hostKey: string;
  isOnline: boolean;
  onListSystemSkills: ReturnType<typeof useRemoteActions>['listSystemSkills'];
  onInspectSkill: ReturnType<typeof useRemoteActions>['inspectSkill'];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  ownerAccess: boolean;
  canChat: boolean;
  canCreateSession: boolean;
  canSwitchModel: boolean;
  canReadWorkspace: boolean;
  canUndoDiff: boolean;
  allowEditBot: boolean;
  allowCreateSchedule: boolean;
  allowWriteMemory: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  router: Router;
  inputRef: React.RefObject<TextInput | null>;
  nearBottomRef: React.MutableRefObject<boolean>;
  sessionGuardRef: React.MutableRefObject<SessionSwitchGuard | null>;
  flashNotice: (text: string, tone?: MobileToastTone) => void;
  queueModalAfterDismiss: (openNext: () => void) => void;
  handleModalDismissed: () => void;

  // Session switcher
  showSessions: boolean;
  setShowSessions: React.Dispatch<React.SetStateAction<boolean>>;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => void;

  // Model picker
  showModels: boolean;
  setShowModels: React.Dispatch<React.SetStateAction<boolean>>;
  modelCatalog: MobileModelCatalog | null;
  resolvedModelSelection: ResolvedMobileModelSelection;
  selectedModelKey: string | undefined;
  setSelectedModelKey: React.Dispatch<React.SetStateAction<string | undefined>>;
  draftModelOverride?: Record<string, unknown>;
  setDraftModelOverride?: (next: Record<string, unknown> | undefined) => void;
  onOpenModelPicker: () => void;

  // Diff & artifact
  showDiffModal: boolean;
  setShowDiffModal: React.Dispatch<React.SetStateAction<boolean>>;
  diffDetail: MobileTurnChangeSetDetail | null;
  loadingDiff: boolean;
  onUndoDiff: (
    changeSetId: string,
  ) => Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }>;
  onReapplyDiff: (
    changeSetId: string,
  ) => Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }>;
  artifactPreview: MobileArtifactPreviewPayload | null;
  setArtifactPreview: React.Dispatch<React.SetStateAction<MobileArtifactPreviewPayload | null>>;

  // Message overflow action sheet
  actionMenuMsg: MobileChatMessage | null;
  retainedActionMenuMsg: MobileChatMessage | null;
  setActionMenuMsg: React.Dispatch<React.SetStateAction<MobileChatMessage | null>>;
  clearRetainedActionMenuMsg: () => void;
  onInspectRun: (runId: string) => void;

  // Search
  showSearchModal: boolean;
  setShowSearchModal: React.Dispatch<React.SetStateAction<boolean>>;
  searchQuery: string;
  searchResults: Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>;
  onSearchQueryChange: (q: string) => void;

  // Workspace files
  showWorkspaceFiles: boolean;
  setShowWorkspaceFiles: React.Dispatch<React.SetStateAction<boolean>>;
  onListWorkspaceFiles: (query?: string) => Promise<MobileWorkspaceFileEntry[]>;
  onReadWorkspaceFile: (
    relativePath: string,
  ) => Promise<{ relativePath: string; bytes: number; text: string; truncated: boolean }>;

  // Inspector / editor / capabilities / schedule
  showInspector: boolean;
  setShowInspector: React.Dispatch<React.SetStateAction<boolean>>;
  sessionContextSnap: MobileSessionContextSnapshot | null;
  setSessionContextSnap: React.Dispatch<React.SetStateAction<MobileSessionContextSnapshot | null>>;
  showEditBot: boolean;
  setShowEditBot: React.Dispatch<React.SetStateAction<boolean>>;
  showCapabilities: boolean;
  setShowCapabilities: React.Dispatch<React.SetStateAction<boolean>>;
  capabilitiesInitialTab: 'mcp' | 'skills' | undefined;
  setCapabilitiesInitialTab: React.Dispatch<React.SetStateAction<'mcp' | 'skills' | undefined>>;
  showAddSchedule: boolean;
  setShowAddSchedule: React.Dispatch<React.SetStateAction<boolean>>;
  editingSchedule: MobileScheduleSummary | null;
  setEditingSchedule: React.Dispatch<React.SetStateAction<MobileScheduleSummary | null>>;

  // Side question
  sideQuestionAnchor: MobileChatMessage | null;
  retainedSideQuestionAnchor: MobileChatMessage | null;
  setSideQuestionAnchor: React.Dispatch<React.SetStateAction<MobileChatMessage | null>>;
  clearRetainedSideQuestionAnchor: () => void;
  sideQuestionExcerpt?: string | null;
  setSideQuestionExcerpt?: React.Dispatch<React.SetStateAction<string | null>>;
  sideQuestionInput: string;
  setSideQuestionInput: React.Dispatch<React.SetStateAction<string>>;
  sideQuestionAnswer: string | null;
  setSideQuestionAnswer: React.Dispatch<React.SetStateAction<string | null>>;
  sideQuestionBusy: boolean;
  setSideQuestionBusy: React.Dispatch<React.SetStateAction<boolean>>;

  // Free text selection sheet
  selectionSheetRequest?: MobileTextSelectionRequest | null;
  onOpenSelectText?: (msg: MobileChatMessage) => void;
  onCloseSelectionSheet?: () => void;
  onQuoteSelectionExcerpt?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onSideQuestionSelectionExcerpt?: (selectedText: string, request: MobileTextSelectionRequest) => void;

  // Group create / rewind / run detail / attach sheet
  showCreateGroupFromBot: boolean;
  setShowCreateGroupFromBot: React.Dispatch<React.SetStateAction<boolean>>;
  rewindPreview: MobileRewindPreview | null;
  setRewindPreview: React.Dispatch<React.SetStateAction<MobileRewindPreview | null>>;
  committingRewind: boolean;
  setCommittingRewind: React.Dispatch<React.SetStateAction<boolean>>;
  showRunDetail: boolean;
  setShowRunDetail: React.Dispatch<React.SetStateAction<boolean>>;
  loadingRunDetail: boolean;
  runDetail: MobileRunInspectDetail | null;
  showAttachSheet: boolean;
  setShowAttachSheet: React.Dispatch<React.SetStateAction<boolean>>;
  memoryReceiptRequest?: MobileMemoryReceiptSheetRequest | null;
  setMemoryReceiptRequest?: React.Dispatch<React.SetStateAction<MobileMemoryReceiptSheetRequest | null>>;
  inspectorInitialTab?: 'overview' | 'memory' | 'activity';
  setInspectorInitialTab?: React.Dispatch<React.SetStateAction<'overview' | 'memory' | 'activity' | undefined>>;
  locationEnabled: boolean;
  onPickAttachment: (kind: 'camera' | 'library' | 'file' | 'clipboard') => void;
  onAttachLocation: (precision: MobileLocationPrecision) => void;
  shareController?: MobileConversationShareController;
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenComposerShortcut?: (mode: 'slash' | 'mention') => { opened: boolean; synthetic?: boolean };
}

export function BotChatScreenModals(props: BotChatScreenModalsProps) {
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
    draft,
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

  const sessionsByBot = useChatStore((s) => s.conversationsByBot);
  const allScheduleSessions = useMemo(() => {
    const byId = new Map<string, MobileConversationItem>();
    for (const list of Object.values(sessionsByBot)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) byId.set(item.id, item);
    }
    for (const item of conversations) byId.set(item.id, item);
    return Array.from(byId.values());
  }, [conversations, sessionsByBot]);

  const projects = useRosterStore((s) => s.projects);
  const projectNamesById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  return (
    <>
      <SessionSwitcherModal
        visible={showSessions}
        language={language}
        conversations={conversations}
        archivedConversations={archivedConversations}
        projectNamesById={projectNamesById}
        activeSessionId={resolvedSessionId}
        draftSessionId={draft.trim() ? resolvedSessionId : undefined}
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

      <ModelPickerModal
        visible={showModels}
        language={language}
        catalog={modelCatalog}
        botSelection={isSessionScopedPicker ? (activeSessionOverride ?? bot?.selection) : bot?.selection}
        resolvedSelection={isSessionScopedPicker ? resolvedModelSelection : botDefaultSelection}
        activeSelectionKey={isSessionScopedPicker ? selectedModelKey : botDefaultSelection.selectionKey}
        scopeHint={
          isSessionScopedPicker
            ? tMobile(language, 'mobile.bots.sessionModelScopeHint', { defaultModel: botDefaultSelection.label })
            : undefined
        }
        hasOverride={isSessionScopedPicker ? Boolean(activeSessionOverride) : Boolean(bot?.selection)}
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
        onSelect={(selection) => {
          setShowModels(false);
          const scope = modelPickerScope;
          setModelPickerScope('session');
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
            void setConversationModelOverride(plan.botId, plan.sessionId, plan.selection)
              .then((updated) => {
                if (updated && !updated.modelOverride) {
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
                return getConversationContext(plan.botId, plan.sessionId)
                  .then((snap) => setSessionContextSnap(snap))
                  .catch(() => {
                    // Best-effort context gauge refresh after session model switch.
                  });
              })
              .catch((err) => {
                setSelectedModelKey(resolvedModelSelection.selectionKey);
                const code = (err as { code?: string } | null)?.code;
                if (code === 'REMOTE_ACTION_NOT_ALLOWED' || code === 'UNKNOWN_ACTION') {
                  flashNotice(tMobile(language, 'mobile.bots.sessionModelOverrideUnsupportedHost'));
                } else {
                  flashNotice(formatRemoteErrorMessage(err, language));
                }
              });
          } else if (plan.kind === 'stage_draft') {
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
          } else if (plan.kind === 'persist_bot_default') {
            setSelectedModelKey(plan.selectionKey);
            void selectBotModel(plan.botId, plan.selection).catch((err) => {
              setSelectedModelKey(resolvedModelSelection.selectionKey);
              flashNotice(formatRemoteErrorMessage(err, language));
            });
          }
        }}
        onClose={() => {
          setShowModels(false);
          setModelPickerScope('session');
        }}
      />

      <UnifiedDiffModal
        visible={showDiffModal}
        language={language}
        detail={diffDetail}
        loading={loadingDiff}
        onUndo={onUndoDiff}
        onReapply={canUndoDiff ? onReapplyDiff : undefined}
        onClose={() => setShowDiffModal(false)}
      />

      <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />

      {/* Secondary message overflow sheet (`More ⋯` from MessageActionBar) */}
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

      {/* Top-anchored conversation search modal (pageSheet on iOS, centered card on Android tablet) */}
      <BotSearchModal
        visible={showSearchModal}
        language={language}
        query={searchQuery}
        results={searchResults}
        onChangeQuery={onSearchQueryChange}
        onSelectSession={onSelectSession}
        onClose={() => setShowSearchModal(false)}
      />

      <WorkspaceFilesModal
        visible={showWorkspaceFiles}
        language={language}
        onListFiles={onListWorkspaceFiles}
        onReadFile={onReadWorkspaceFile}
        onClose={() => setShowWorkspaceFiles(false)}
      />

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
        onSetMemoryTier={setBotMemoryTier}
        onSetMemoryPinned={setBotMemoryPinned}
        onSetMemoryExpiry={setBotMemoryExpiry}
        onRestoreRetiredMemory={restoreRetiredBotMemory}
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
        onArchived={() => router.back()}
        onClose={() => setShowEditBot(false)}
      />

      {bot ? (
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

      <MobileTextSelectionSheet
        request={selectionSheetRequest ?? null}
        language={language}
        onClose={() => onCloseSelectionSheet?.()}
        onDismiss={handleModalDismissed}
        onQuoteSelection={onQuoteSelectionExcerpt}
        onSideQuestionSelection={onSideQuestionSelectionExcerpt}
        onNotice={flashNotice}
      />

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

      <RunDetailInspectModal
        visible={showRunDetail}
        loading={loadingRunDetail}
        detail={runDetail}
        language={language}
        onClose={() => setShowRunDetail(false)}
      />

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

      {props.shareController ? (
        <MobileConversationShareHost
          controller={props.shareController}
          language={language}
          onResolveImageUri={props.onResolveImageUri}
        />
      ) : null}
    </>
  );
}
