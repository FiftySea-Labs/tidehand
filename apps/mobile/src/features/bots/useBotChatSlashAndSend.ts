import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, Share, type TextInput } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import type { MobileLocationSnapshot } from '@tidehand/remote-protocol';
import { renderMentionDisplayText, type SlashCommandSpec, type StructuredContextRef } from '@tidehand/composer-kit';
import type { BotChatComposerQuote } from '../../components/bot-chat/BotChatComposerAttachmentsBar';
import { useRemoteActions, type RemoteAppActionsValue } from '../../context/RemoteAppContext';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';
import type { useMobileComposerKit } from '../composer/useMobileComposerKit';
import { cleanupPastedTempUri, isPastedTempUri } from '../media/composerPasteHelpers';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { buildQuotedMessagePrefix } from './bot-chat-helpers';
import { resolveMobileSendDispatchTarget, type MobileSendDispatchIntent } from './botComposerSendMode';
import type {
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileFailedRunSummary,
} from './botChatStore';
import type { ComposerAttachmentItem } from './botChatScreenStyles';
import {
  createPostSendClearGuard,
  createSendSubmissionGate,
  type PostSendClearGuard,
  type SendSubmissionGate,
} from './postSendClearGuard';

export function useBotChatSlashAndSend(params: {
  botId: string;
  bot: MobileBotSummary | undefined;
  draft?: string;
  resolvedSessionId: string | undefined;
  activeConversation: MobileConversationItem | undefined;
  messages: readonly MobileChatMessage[];
  language: MobileLanguage;
  canChat: boolean;
  canSend: boolean;
  isStreaming: boolean;
  pendingAskUser?: boolean;
  activeStreamRunId: string | undefined;
  quotedMessage: BotChatComposerQuote | null;
  editingMessageId: string | null;
  readyAttachmentIds: readonly string[];
  attachments: readonly ComposerAttachmentItem[];
  attachedLocation: MobileLocationSnapshot | null;
  composerKit: ReturnType<typeof useMobileComposerKit>;
  nearBottomRef: { current: boolean };
  onUserSend?: () => void;
  inputRef: React.RefObject<TextInput | null>;
  postSendGuard?: PostSendClearGuard;
  stopVoiceDictation?: () => void;
  voiceDictatedRef?: { current: boolean };
  ensureActiveSessionId: () => Promise<string | undefined>;
  handleCreateSession: () => Promise<void>;
  handleOpenModelPicker: () => Promise<void>;
  handleInspectRun: (runId: string) => Promise<void>;
  flashNotice: (msg: string, tone?: 'neutral' | 'info' | 'success' | 'warning' | 'error') => void;
  setDraft: (value: string) => void;
  setSessionId: (id: string | undefined) => void;
  setAttachments: React.Dispatch<React.SetStateAction<ComposerAttachmentItem[]>>;
  setAttachedLocation: (v: MobileLocationSnapshot | null) => void;
  setQuotedMessage: (v: BotChatComposerQuote | null) => void;
  setEditingMessageId: (v: string | null) => void;
  setSideQuestionAnchor: (v: MobileChatMessage | null) => void;
  setSideQuestionInput: (v: string) => void;
  setSideQuestionAnswer: (v: string | null) => void;
  compactConversation: RemoteAppActionsValue['compactConversation'];
  setConversationPlanMode: RemoteAppActionsValue['setConversationPlanMode'];
  exportConversationMarkdown: RemoteAppActionsValue['exportConversationMarkdown'];
  cancelRun: RemoteAppActionsValue['cancelRun'];
  editAndResendBotMessage: RemoteAppActionsValue['editAndResendBotMessage'];
  steerOrQueueBotMessage: RemoteAppActionsValue['steerOrQueueBotMessage'];
  sendBotMessage: RemoteAppActionsValue['sendBotMessage'];
  retryBotMessage: RemoteAppActionsValue['retryBotMessage'];
  extraContextRefs?: readonly StructuredContextRef[];
  onSessionResolved?: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
}) {
  const {
    botId,
    bot,
    draft,
    resolvedSessionId,
    activeConversation,
    messages,
    language,
    canChat,
    canSend,
    isStreaming,
    pendingAskUser = false,
    activeStreamRunId,
    quotedMessage,
    editingMessageId,
    readyAttachmentIds,
    attachments,
    attachedLocation,
    composerKit,
    nearBottomRef,
    onUserSend,
    inputRef,
    postSendGuard: externalPostSendGuard,
    stopVoiceDictation,
    voiceDictatedRef,
    ensureActiveSessionId,
    handleCreateSession,
    handleOpenModelPicker,
    handleInspectRun,
    flashNotice,
    setDraft,
    setSessionId,
    setAttachments,
    setAttachedLocation,
    setQuotedMessage,
    setEditingMessageId,
    setSideQuestionAnchor,
    setSideQuestionInput,
    setSideQuestionAnswer,
    compactConversation,
    setConversationPlanMode,
    exportConversationMarkdown,
    cancelRun,
    editAndResendBotMessage,
    steerOrQueueBotMessage,
    sendBotMessage,
    retryBotMessage,
    extraContextRefs,
    onSessionResolved,
  } = params;
  const { dismissInboxItems } = useRemoteActions();

  const draftRef = useRef(draft ?? '');
  draftRef.current = draft ?? '';
  const composerKitRef = useRef(composerKit);
  composerKitRef.current = composerKit;
  useEffect(() => {
    if (!draft?.trim() && voiceDictatedRef) voiceDictatedRef.current = false;
  }, [draft, voiceDictatedRef]);
  useEffect(() => {
    if (voiceDictatedRef) voiceDictatedRef.current = false;
  }, [botId, resolvedSessionId, voiceDictatedRef]);
  const [sendCommitState, setSendCommitState] = useState<{ seq: number; text: string }>({ seq: 0, text: '' });
  const internalPostSendGuardRef = useRef<PostSendClearGuard | null>(null);
  if (!externalPostSendGuard && !internalPostSendGuardRef.current) {
    internalPostSendGuardRef.current = createPostSendClearGuard({ windowMs: 600 });
  }
  const postSendGuard = externalPostSendGuard ?? internalPostSendGuardRef.current!;
  const sendGateRef = useRef<SendSubmissionGate | null>(null);
  if (!sendGateRef.current) {
    sendGateRef.current = createSendSubmissionGate();
  }

  const prevScopeRef = useRef({ botId, sessionId: resolvedSessionId });
  useEffect(() => {
    const prev = prevScopeRef.current;
    prevScopeRef.current = { botId, sessionId: resolvedSessionId };
    if (prev.botId === botId && prev.sessionId === resolvedSessionId) return;
    // Initial binding from undefined -> newly created/loaded session for the same BOT must NOT
    // clear freshly armed send guards or interrupt active voice dictation.
    if (prev.botId === botId && !prev.sessionId && resolvedSessionId) return;
    stopVoiceDictation?.();
    sendGateRef.current?.reset();
    postSendGuard.disarm();
  }, [botId, resolvedSessionId, postSendGuard, stopVoiceDictation]);

  async function executeSlashCommand(cmdId: SlashCommandSpec['id'], arg = '', options?: { preserveDraft?: boolean }) {
    if (!botId) return;
    const keepDraft = Boolean(options?.preserveDraft) && cmdId !== 'new';
    const clearOrDismiss = () => {
      if (keepDraft) {
        composerKit.dismissPalette();
      } else {
        stopVoiceDictation?.();
        setDraft('');
        composerKit.clearComposerState();
      }
    };
    if (cmdId === 'new') {
      stopVoiceDictation?.();
      setDraft('');
      composerKit.clearComposerState();
      await handleCreateSession();
      return;
    }
    if (cmdId === 'model') {
      clearOrDismiss();
      Keyboard.dismiss();
      void handleOpenModelPicker();
      return;
    }
    if (cmdId === 'compact') {
      if (!resolvedSessionId) return;
      clearOrDismiss();
      await compactConversation(botId, resolvedSessionId);
      flashNotice(tMobile(language, 'mobile.bots.contextCompacted'));
      return;
    }
    if (cmdId === 'plan') {
      if (!resolvedSessionId) return;
      clearOrDismiss();
      const nextEnabled = !activeConversation?.planMode;
      await setConversationPlanMode(botId, resolvedSessionId, nextEnabled);
      flashNotice(tMobile(language, nextEnabled ? 'common.session.planModeOn' : 'common.session.planModeOff'));
      return;
    }
    if (cmdId === 'export') {
      if (!resolvedSessionId) return;
      clearOrDismiss();
      const exported = await exportConversationMarkdown(botId, resolvedSessionId).catch(() => undefined);
      if (exported?.markdown) {
        await Share.share({ message: exported.markdown, title: exported.fileName }).catch(async () => {
          await Clipboard.setStringAsync(exported.markdown).catch(() => {});
          flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
        });
      }
      return;
    }
    if (cmdId === 'side') {
      clearOrDismiss();
      const anchor = messages[messages.length - 1] ?? {
        id: 'side-anchor',
        role: 'assistant' as const,
        text: activeConversation?.title ?? bot?.name ?? '',
        createdAt: Date.now(),
      };
      setSideQuestionAnchor(anchor);
      setSideQuestionInput(arg);
      setSideQuestionAnswer(null);
      return;
    }
    if (cmdId === 'to-flow') {
      composerKit.dismissPalette();
      const basePrompt = tMobile(language, 'common.composer.slash.toFlowPrompt');
      const rawExisting = keepDraft ? draftRef.current : '';
      const trimmedExisting = rawExisting.trim();
      if (trimmedExisting) {
        const leadingTrimmed = rawExisting.length - rawExisting.trimStart().length;
        const prefix = `${basePrompt}\n\n`;
        const shift = prefix.length - leadingTrimmed;
        const shiftedTracked = composerKit.trackedMentions
          .map((m) => ({ ...m, start: m.start + shift, end: m.end + shift }))
          .filter((m) => m.start >= prefix.length && m.end <= prefix.length + trimmedExisting.length);
        composerKit.restoreComposerState(`${prefix}${trimmedExisting}`, shiftedTracked, composerKit.trayContextRefs);
      } else {
        composerKit.restoreComposerState(basePrompt, [], []);
      }
      return;
    }
    if (cmdId === 'help') {
      clearOrDismiss();
      flashNotice('/new · /compact · /model · /plan · /export · /side · /to-flow · @');
    }
  }

  function handleSelectSlashCommand(cmd: SlashCommandSpec) {
    void executeSlashCommand(cmd.id, '', { preserveDraft: composerKit.syntheticSlashOpen }).catch((err) =>
      flashNotice(formatRemoteErrorMessage(err, language)),
    );
  }

  async function submitComposerMessage(intent: MobileSendDispatchIntent) {
    if (!botId) return;
    if (!canChat) {
      flashNotice(tMobile(language, 'mobile.bots.yourSharedAccessRoleIs'));
      return;
    }

    // Always allow Stop immediately even during post-send cooldown (default primary button only).
    if (intent === 'default' && isStreaming && !canSend && activeStreamRunId) {
      try {
        await cancelRun(activeStreamRunId);
      } catch (err) {
        flashNotice(formatRemoteErrorMessage(err, language));
      }
      return;
    }

    if (intent === 'steer' && (!isStreaming || !canSend || editingMessageId)) {
      return;
    }

    const sendGate = sendGateRef.current!;
    if (!sendGate.beginCommit()) return;
    let commitReleased = false;
    const releaseCommit = () => {
      if (commitReleased) return;
      commitReleased = true;
      sendGate.finishCommit();
    };

    try {
      const { wireText, contextRefs, slashInvocation } = composerKit.serializeForSend();
      const isExecutableSlash = Boolean(slashInvocation && readyAttachmentIds.length === 0);
      if (!canSend && !isExecutableSlash) {
        releaseCommit();
        return;
      }

      // Synchronously stop active voice dictation only once a real send or slash command
      // is confirmed, so tapping an empty Send button never interrupts ongoing dictation.
      stopVoiceDictation?.();

      if (isExecutableSlash && slashInvocation) {
        releaseCommit();
        await executeSlashCommand(slashInvocation.id, slashInvocation.arg);
        return;
      }

      let targetSessionId: string | undefined;
      try {
        targetSessionId = await ensureActiveSessionId();
      } catch (createErr) {
        flashNotice(formatRemoteErrorMessage(createErr, language), 'error');
        releaseCommit();
        return;
      }
      if (!targetSessionId) {
        releaseCommit();
        return;
      }

      const rawText = wireText;
      const quoteLabel = buildQuotedMessagePrefix(
        quotedMessage,
        tMobile(language, 'mobile.bots.image'),
        renderMentionDisplayText,
      );
      const text = quoteLabel ? `> ${quoteLabel}\n\n${rawText}` : rawText;
      const attachmentIds = [...readyAttachmentIds];
      const attachmentPreviews: MobileChatAttachment[] = attachments
        .filter((a) => a.status === 'ready' && a.attachmentId)
        .map((a) => ({
          id: a.attachmentId!,
          name: a.name,
          mimeType: a.sourceAsset?.mimeType ?? (a.isImage ? 'image/jpeg' : undefined),
          kind: a.isImage ? 'image' : 'file',
          localUri: a.uri,
        }));
      const editTargetId = editingMessageId;
      const editingTarget = editTargetId ? messages.find((m) => m.id === editTargetId && m.role === 'user') : undefined;
      if (editTargetId && !rawText.trim() && !editingTarget?.location) {
        releaseCommit();
        return;
      }
      const locationToSend = attachedLocation ?? undefined;
      const wasVoiceDictated = voiceDictatedRef?.current === true;
      const rollbackSnapshot = {
        draft: draft ?? rawText,
        trackedMentions: [...composerKit.trackedMentions],
        trayContextRefs: [...composerKit.trayContextRefs],
        attachments: [...attachments],
        location: attachedLocation,
        quote: quotedMessage,
        editingId: editTargetId,
        voiceDictated: wasVoiceDictated,
      };
      const committedDraftText = rollbackSnapshot.draft.trim();
      const hasPayloadExtras = Boolean(
        attachmentIds.length > 0 || locationToSend || contextRefs.length > 0 || editTargetId || quotedMessage,
      );
      const gateDecision = sendGate.commitPayload({
        text: committedDraftText || text.trim(),
        hasPayloadExtras,
      });
      if (!gateDecision.allowed) {
        if (gateDecision.reason === 'echo') {
          if (Platform.OS === 'ios') {
            postSendGuard?.arm(committedDraftText);
            inputRef.current?.clear?.();
            inputRef.current?.setNativeProps?.({ text: '' });
          }
          setDraft('');
          draftRef.current = '';
          composerKit.clearComposerState();
        }
        releaseCommit();
        return;
      }

      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        // Arm the clear guard and clear the native TextInput synchronously before React
        // commits `setDraft('')`, closing the `useEffect` race window for iOS dictation/IME.
        if (committedDraftText) {
          postSendGuard?.arm(committedDraftText);
        }
        inputRef.current?.clear?.();
        inputRef.current?.setNativeProps?.({ text: '' });
      }

      setDraft('');
      draftRef.current = '';
      if (voiceDictatedRef) voiceDictatedRef.current = false;
      composerKit.clearComposerState();
      setAttachments([]);
      setAttachedLocation(null);
      setQuotedMessage(null);
      setEditingMessageId(null);
      nearBottomRef.current = true;
      onUserSend?.();
      if (committedDraftText) {
        setSendCommitState((prev) => ({ seq: prev.seq + 1, text: committedDraftText }));
      }
      releaseCommit();

      try {
        const mergedContextRefs: StructuredContextRef[] = [];
        const seenContextKeys = new Set<string>();
        for (const ref of [...contextRefs, ...(extraContextRefs ?? [])]) {
          const key = `${ref.kind}:${ref.id}`;
          if (seenContextKeys.has(key)) continue;
          seenContextKeys.add(key);
          mergedContextRefs.push(ref);
        }

        const dispatchTarget = resolveMobileSendDispatchTarget({
          intent,
          isStreaming,
          canSend,
          hasActiveRunId: Boolean(activeStreamRunId),
          isEditing: Boolean(editTargetId),
          hasAttachments: attachmentIds.length > 0,
          hasLocation: Boolean(locationToSend),
          hasContextRefs: mergedContextRefs.length > 0,
          hasTrimmedText: Boolean(text.trim()),
        });

        if (dispatchTarget === 'edit_and_resend' && editTargetId) {
          await editAndResendBotMessage(botId, targetSessionId, editTargetId, rawText.trim(), {
            allowEmpty: Boolean(editingTarget?.location),
          });
          flashNotice(tMobile(language, 'mobile.bots.editedAndResent'));
          return;
        }

        if (dispatchTarget === 'steer_active') {
          const res = await steerOrQueueBotMessage(
            botId,
            targetSessionId,
            activeStreamRunId,
            text,
            wasVoiceDictated ? { voiceDictation: true } : undefined,
          );
          if (res.delivery === 'queued_offline') {
            const online = useHostSessionStore.getState().connectionState.kind === 'online';
            flashNotice(
              tMobile(language, online ? 'mobile.bots.outboxWaitingToRetry' : 'mobile.bots.outboxWaitingForConnection'),
            );
          } else if (res.delivery === 'steered') {
            flashNotice(translateMobile(language, 'chatSteeredHint'));
          } else if (res.delivery === 'queued' && res.queued !== false) {
            flashNotice(
              res.reason === 'QUEUE_ONLY'
                ? translateMobile(language, 'chatQueuedHint')
                : res.reason === 'STEER_UNSUPPORTED'
                  ? tMobile(language, 'mobile.bots.engineDoesNotSupportMid')
                  : tMobile(language, 'mobile.bots.queuedFirstForNextTurn'),
            );
          }
          return;
        }

        if (dispatchTarget === 'noop') return;

        const directAskUserReply = Boolean(
          pendingAskUser &&
            !rollbackSnapshot.quote &&
            attachmentIds.length === 0 &&
            !locationToSend &&
            mergedContextRefs.length === 0 &&
            text.trim(),
        );

        const sendResult = await sendBotMessage(
          botId,
          targetSessionId,
          text,
          attachmentIds.length ? attachmentIds : undefined,
          attachmentPreviews.length ? attachmentPreviews : undefined,
          locationToSend,
          mergedContextRefs.length ? mergedContextRefs : undefined,
          undefined,
          wasVoiceDictated || directAskUserReply
            ? {
                ...(wasVoiceDictated ? { voiceDictation: true as const } : {}),
                ...(directAskUserReply ? { directAskUserReply: true } : {}),
              }
            : undefined,
        );
        const resolvedNextSessionId = sendResult?.sessionId ?? targetSessionId;
        if (resolvedNextSessionId && resolvedNextSessionId !== targetSessionId) {
          setSessionId(resolvedNextSessionId);
        }
        if (resolvedNextSessionId) {
          onSessionResolved?.(
            resolvedNextSessionId,
            sendResult?.rolledOverFromSessionId
              ? {
                  rolledOverFromSessionId: sendResult.rolledOverFromSessionId,
                  rolloverReason: sendResult.rolloverReason,
                }
              : undefined,
          );
        }
        if (sendResult?.queuedOffline) {
          const online = useHostSessionStore.getState().connectionState.kind === 'online';
          flashNotice(
            tMobile(language, online ? 'mobile.bots.outboxWaitingToRetry' : 'mobile.bots.outboxWaitingForConnection'),
          );
        } else if (sendResult?.queued && !sendResult.resolvedAttentionId) {
          flashNotice(translateMobile(language, 'chatQueuedHint'));
        }
        // Clean up any non-image pasted temp files right after send; pasted image URIs remain
        // available for in-session thumbnail cache and are swept after 24h on startup.
        for (const sentAtt of rollbackSnapshot.attachments) {
          if (!sentAtt.isImage && isPastedTempUri(sentAtt.uri)) {
            void cleanupPastedTempUri(sentAtt.uri);
          }
        }
      } catch (sendErr) {
        if (sendGate.rollback(gateDecision.token)) {
          postSendGuard?.disarm();
        }
        if (committedDraftText) {
          setSendCommitState((prev) => ({ seq: prev.seq + 1, text: '' }));
        }
        if (!draftRef.current.trim()) {
          composerKit.restoreComposerState(
            rollbackSnapshot.draft,
            rollbackSnapshot.trackedMentions,
            rollbackSnapshot.trayContextRefs,
          );
          setAttachments(rollbackSnapshot.attachments);
          setAttachedLocation(rollbackSnapshot.location);
          setQuotedMessage(rollbackSnapshot.quote);
          setEditingMessageId(rollbackSnapshot.editingId);
          if (voiceDictatedRef && rollbackSnapshot.voiceDictated) voiceDictatedRef.current = true;
        }
        throw sendErr;
      }
    } catch (err) {
      flashNotice(formatRemoteErrorMessage(err, language));
    } finally {
      releaseCommit();
    }
  }

  function handleSend() {
    return submitComposerMessage('default');
  }

  function handleSteer() {
    return submitComposerMessage('steer');
  }

  const [retryingFailedRunId, setRetryingFailedRunId] = useState<string | null>(null);
  const retryingFailedRunRef = useRef<string | null>(null);

  const handleRetryFailedRun = useCallback(
    (failed: MobileFailedRunSummary) => {
      if (!canChat || !resolvedSessionId) return;
      if (retryingFailedRunRef.current === failed.runId) return;
      retryingFailedRunRef.current = failed.runId;
      setRetryingFailedRunId(failed.runId);
      void retryBotMessage(botId, resolvedSessionId, failed.userMessageId, failed.runId)
        .catch((err) => {
          flashNotice(formatRemoteErrorMessage(err, language));
        })
        .finally(() => {
          if (retryingFailedRunRef.current === failed.runId) {
            retryingFailedRunRef.current = null;
            setRetryingFailedRunId(null);
          }
        });
    },
    [botId, canChat, flashNotice, language, resolvedSessionId, retryBotMessage],
  );

  const handleEditFailedUserMessage = useCallback(
    (target: MobileChatMessage) => {
      if (target.role !== 'user' || (!target.text.trim() && !target.location)) return;
      setEditingMessageId(target.id);
      if (voiceDictatedRef) voiceDictatedRef.current = false;
      composerKitRef.current.clearComposerState();
      setDraft(target.text);
      composerKitRef.current.onChangeText(target.text);
      setTimeout(() => inputRef.current?.focus(), 60);
    },
    [inputRef, setDraft, setEditingMessageId, voiceDictatedRef],
  );

  const handleInspectFailedRun = useCallback(
    (runId: string) => {
      void handleInspectRun(runId);
    },
    [handleInspectRun],
  );

  const handleDismissFailedRun = useCallback(
    (runId: string) => {
      if (!resolvedSessionId) return;
      useRunStreamStore.getState().dismissSessionFailedRun(resolvedSessionId, runId);
      if (dismissInboxItems) {
        void dismissInboxItems([`failed_bot_turn:${resolvedSessionId}`, `switch_offer:${runId}`]).catch(() => {});
      }
    },
    [dismissInboxItems, resolvedSessionId],
  );

  return {
    executeSlashCommand,
    handleSelectSlashCommand,
    handleSend,
    handleSteer,
    postSendGuard,
    sendCommitSeq: sendCommitState.seq,
    lastSentText: sendCommitState.text,
    retryingFailedRunId,
    handleRetryFailedRun,
    handleEditFailedUserMessage,
    handleInspectFailedRun,
    handleDismissFailedRun,
  };
}
