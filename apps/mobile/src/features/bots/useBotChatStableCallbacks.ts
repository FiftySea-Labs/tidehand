import type React from 'react';
import { useCallback } from 'react';
import type { TextInput } from 'react-native';
import type { MemoryReadReceipt, MobileLocationPrecision } from '@tidehand/remote-protocol';
import type { MobileMemoryReceiptSheetRequest } from '../../components/MemoryReadsFooter';
import type { MobileToastTone } from '../../components/toast';
import type { RemoteAppActionsValue } from '../../context/RemoteAppContext';
import type { MobileArtifactRecord } from '../files/diffAndFilesStore';
import type { MobileScheduleSummary } from '../flows/flowStore';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileLanguage } from '../../i18n';
import { tMobile } from '../../i18n';
import { useFlowStore } from '../../stores/remoteStores';
import type { MobileChatAttachment, MobileFailedRunSummary } from './botChatStore';
import type { useMobileComposerKit } from '../composer/useMobileComposerKit';

export interface UseBotChatStableCallbacksParams {
  botId: string;
  resolvedSessionId: string | undefined;
  language: MobileLanguage;
  hostCapabilities: ReadonlySet<string>;
  inputRef: React.RefObject<TextInput | null>;
  composerKitRef: React.RefObject<ReturnType<typeof useMobileComposerKit>>;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  setSessionId: React.Dispatch<React.SetStateAction<string | undefined>>;
  setShowSessions: React.Dispatch<React.SetStateAction<boolean>>;
  setShowHeaderMenu: React.Dispatch<React.SetStateAction<boolean>>;
  setMemoryReceiptRequest: React.Dispatch<React.SetStateAction<MobileMemoryReceiptSheetRequest | null>>;
  setEditingSchedule: React.Dispatch<React.SetStateAction<MobileScheduleSummary | null>>;
  setShowAddSchedule: React.Dispatch<React.SetStateAction<boolean>>;
  onSessionResolved?: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
  flashNotice: (text: string, tone?: MobileToastTone) => void;
  handleOpenMessageAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => Promise<void>;
  handlePreviewArtifact: (runId: string, artifact: MobileArtifactRecord) => Promise<void>;
  handleOpenDiff: (changeSetId: string) => Promise<void>;
  handleLoadOlder: () => Promise<void>;
  retryOutboxMessage: RemoteAppActionsValue['retryOutboxMessage'];
  cancelOutboxMessage: RemoteAppActionsValue['cancelOutboxMessage'];
  splitQueuedRunToNewSession: RemoteAppActionsValue['splitQueuedRunToNewSession'];
  sendProactiveFeedbackAction: RemoteAppActionsValue['sendProactiveFeedbackAction'];
  sendBotMessage: RemoteAppActionsValue['sendBotMessage'];
  mergeQueuedRuns: RemoteAppActionsValue['mergeQueuedRuns'];
  reorderQueuedMessages: RemoteAppActionsValue['reorderQueuedMessages'];
  setConversationModelOverride: RemoteAppActionsValue['setConversationModelOverride'];
  handleRetryFailedRun: (failed: MobileFailedRunSummary) => void;
  handleSelectSession: (sid: string) => Promise<void>;
  handleCreateSession: () => Promise<void>;
  handleOpenModelPicker: () => Promise<void>;
  handleInspectRun: (rid: string) => Promise<void>;
  handlePickAndUpload: (kind: 'camera' | 'library' | 'file' | 'clipboard') => Promise<void>;
  handleAttachLocation: (precision: MobileLocationPrecision) => Promise<void>;
}

/**
 * Provides referentially stable `useCallback` wrappers for `BotChatMessageList`
 * and `BotChatScreenModals` so keystroke `draft` updates never break `React.memo`.
 */
export function useBotChatStableCallbacks(params: UseBotChatStableCallbacksParams) {
  const {
    botId,
    resolvedSessionId,
    language,
    hostCapabilities,
    inputRef,
    composerKitRef,
    setDraft,
    setSessionId,
    setShowSessions,
    setShowHeaderMenu,
    setMemoryReceiptRequest,
    setEditingSchedule,
    setShowAddSchedule,
    onSessionResolved,
    flashNotice,
    handleOpenMessageAttachment,
    handlePreviewArtifact,
    handleOpenDiff,
    handleLoadOlder,
    retryOutboxMessage,
    cancelOutboxMessage,
    splitQueuedRunToNewSession,
    sendProactiveFeedbackAction,
    sendBotMessage,
    mergeQueuedRuns,
    reorderQueuedMessages,
    setConversationModelOverride,
    handleRetryFailedRun,
    handleSelectSession,
    handleCreateSession,
    handleOpenModelPicker,
    handleInspectRun,
    handlePickAndUpload,
    handleAttachLocation,
  } = params;

  const handlePickStarterPrompt = useCallback(
    (prompt: string) => {
      setDraft(prompt);
      inputRef.current?.focus();
    },
    [inputRef, setDraft],
  );
  const handleOpenMessageAttachmentCb = useCallback(
    (att: MobileChatAttachment, resolvedUri?: string, siblingImages?: readonly MobileChatAttachment[]) =>
      void handleOpenMessageAttachment(att, resolvedUri, siblingImages),
    [handleOpenMessageAttachment],
  );
  const handlePreviewArtifactCb = useCallback(
    (runId: string, artifact: MobileArtifactRecord) => void handlePreviewArtifact(runId, artifact),
    [handlePreviewArtifact],
  );
  const handleOpenDiffCb = useCallback((id: string) => void handleOpenDiff(id), [handleOpenDiff]);
  const handleLoadOlderCb = useCallback(() => void handleLoadOlder(), [handleLoadOlder]);
  const handleRetryOutboxMessageCb = useCallback((id: string) => void retryOutboxMessage(id), [retryOutboxMessage]);
  const handleCancelOutboxMessageCb = useCallback((id: string) => void cancelOutboxMessage(id), [cancelOutboxMessage]);

  const handleOpenFailedSchedule = useCallback(
    (scheduleId: string) => {
      const matched = useFlowStore.getState().schedules.find((s) => s.id === scheduleId);
      if (!matched) return;
      setEditingSchedule(matched);
      setShowAddSchedule(true);
    },
    [setEditingSchedule, setShowAddSchedule],
  );

  const handleSplitQueuedCb = useCallback(
    async (runId: string) => {
      const res = await splitQueuedRunToNewSession(runId);
      if (!res?.sessionId) return;
      setSessionId(res.sessionId);
      onSessionResolved?.(res.sessionId);
      flashNotice(tMobile(language, 'common.session.splitQueuedDone'), 'success');
    },
    [flashNotice, language, onSessionResolved, setSessionId, splitQueuedRunToNewSession],
  );

  const handleOpenMemoryReadsCb = useCallback(
    (reads: readonly MemoryReadReceipt[]) => {
      if (botId) setMemoryReceiptRequest({ kind: 'reads', botId, reads });
    },
    [botId, setMemoryReceiptRequest],
  );

  const handleInspectMemoryCb = useCallback(
    (targetBotId: string, memoryId: string) => {
      setMemoryReceiptRequest({ kind: 'edit_by_id', botId: targetBotId, memoryId });
    },
    [setMemoryReceiptRequest],
  );

  const handleProactiveFeedbackActionCb = useCallback(
    async (input: {
      blockId: string;
      messageId?: string;
      action: 'act' | 'dismiss' | 'throttle' | 'pause';
      actionId?: string;
      prompt?: string;
    }) => {
      if (hostCapabilities.has('proactive-v1')) {
        await sendProactiveFeedbackAction({ botId, sessionId: resolvedSessionId, ...input });
      } else if (input.action === 'act' && input.prompt && resolvedSessionId) {
        await sendBotMessage(botId, resolvedSessionId, input.prompt);
      }
    },
    [botId, hostCapabilities, resolvedSessionId, sendBotMessage, sendProactiveFeedbackAction],
  );

  const handleMergeQueuedRunsCb = useCallback(
    (sid: string, runIds: string[]) => mergeQueuedRuns(botId ?? '', sid, runIds),
    [botId, mergeQueuedRuns],
  );

  const handleReorderQueuedMessagesCb = useCallback(
    (sid: string, runIds: string[]) => reorderQueuedMessages(botId ?? '', sid, runIds),
    [botId, reorderQueuedMessages],
  );

  const handleResetModelAndRetryFailedRunCb = useCallback(
    (failed: MobileFailedRunSummary) => {
      if (!botId || !resolvedSessionId) return;
      void setConversationModelOverride(botId, resolvedSessionId, null)
        .then(() => handleRetryFailedRun(failed))
        .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
    },
    [botId, flashNotice, handleRetryFailedRun, language, resolvedSessionId, setConversationModelOverride],
  );

  const handleSelectSessionCb = useCallback((sid: string) => void handleSelectSession(sid), [handleSelectSession]);
  const handleCreateSessionCb = useCallback(() => void handleCreateSession(), [handleCreateSession]);
  const handleOpenModelPickerCb = useCallback(() => void handleOpenModelPicker(), [handleOpenModelPicker]);
  const handleInspectRunCb = useCallback((rid: string) => void handleInspectRun(rid), [handleInspectRun]);
  const handlePickAttachmentCb = useCallback(
    (kind: 'camera' | 'library' | 'file' | 'clipboard') => void handlePickAndUpload(kind),
    [handlePickAndUpload],
  );
  const handleAttachLocationCb = useCallback(
    (precision: MobileLocationPrecision) => void handleAttachLocation(precision),
    [handleAttachLocation],
  );
  const handleOpenSessions = useCallback(() => setShowSessions(true), [setShowSessions]);
  const handleOpenHeaderMenu = useCallback(() => setShowHeaderMenu(true), [setShowHeaderMenu]);

  const handleOpenComposerShortcutCb = useCallback(
    (mode: 'slash' | 'mention') =>
      mode === 'slash' ? composerKitRef.current.openSlashTrigger() : composerKitRef.current.openMentionTrigger(),
    [composerKitRef],
  );

  return {
    handlePickStarterPrompt,
    handleOpenMessageAttachmentCb,
    handlePreviewArtifactCb,
    handleOpenDiffCb,
    handleLoadOlderCb,
    handleRetryOutboxMessageCb,
    handleCancelOutboxMessageCb,
    handleOpenFailedSchedule,
    handleSplitQueuedCb,
    handleOpenMemoryReadsCb,
    handleInspectMemoryCb,
    handleProactiveFeedbackActionCb,
    handleMergeQueuedRunsCb,
    handleReorderQueuedMessagesCb,
    handleResetModelAndRetryFailedRunCb,
    handleSelectSessionCb,
    handleCreateSessionCb,
    handleOpenModelPickerCb,
    handleInspectRunCb,
    handlePickAttachmentCb,
    handleAttachLocationCb,
    handleOpenComposerShortcutCb,
    handleOpenSessions,
    handleOpenHeaderMenu,
  };
}
