import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import type { ModelSelection, Run } from '../../../../shared/host';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import { useChatSendAccess } from '../../../shared/composer/chat-send-access';
import type { ProjectChatDraft } from '../../../shared/composer/project-chat-draft';
import { invoke, refreshHostScopes, requestId } from '../../../app/host';
import { clearManualMarkUnreadSuppression } from '../../../app/unread-suppression';
import { collectA2uiBlocksFromMessages } from '../../../shared/execution/a2ui';
import type { AttachmentMeta, ConversationMessage } from '../live-types';
import {
  OPTIMISTIC_ACK_TTL_MS,
  OPTIMISTIC_RUN_TTL_MS,
  type OptimisticBotMessageEntry,
  type OptimisticRunStub,
  buildOptimisticBotRunStub,
  createOptimisticBotMessageEntry,
  createReconciledOptimisticIdTracker,
  isOptimisticBotEntryPersisted,
  makeOptimisticRunId,
  mergeOptimisticBotMessages,
  mergeOptimisticRunStubs,
  shouldRollbackComposerDraft,
} from './optimistic-send';

export const BOT_SEND_REFRESH_SCOPES = ['messages', 'bot_sessions', 'runs'] as const;

export interface BotComposerSendControl {
  isExtrasClean: () => boolean;
  clearExtras: () => void;
  restoreExtras: () => void;
  /** Literal `true` when the submitted draft included voice-dictated text. */
  voiceDictation?: true;
}

export interface CreateBotOptimisticSendOptions {
  botId: () => string;
  sessionId: () => string | undefined;
  projectId?: () => string | undefined;
  projectDraft?: ProjectChatDraft | null;
  isArchived: () => boolean;
  isBurningAnnotations: () => boolean;
  isRemote: () => boolean;
  language: () => 'en' | 'zh-CN';
  persistedTranscript: () => readonly ConversationMessage[];
  authoritativeRuns: () => readonly Run[] | undefined;
  activeRun: () => Run | undefined;
  hasPendingAskUser?: () => boolean;
  draft: () => string;
  setDraft: (value: string) => void;
  stagedAttachments: () => AttachmentMeta[];
  setStagedAttachments: (value: AttachmentMeta[]) => void;
  stagedAnnotations: () => Record<string, ImageAnnotationItem[]>;
  setStagedAnnotations: (value: Record<string, ImageAnnotationItem[]>) => void;
  replyTo: () => ConversationMessage | undefined;
  setReplyTo: (value: ConversationMessage | undefined) => void;
  resolveAttachmentsWithBurnIn: (attachmentIds: string[]) => Promise<string[]>;
  onAnnotationBurnFailed: () => void;
  onBeforeSendClear?: () => void;
  pinToBottom: () => void;
  extraContextRefs?: () => StructuredContextRef[];
  onSessionResolved?: (
    botId: string,
    resolvedSessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
}

export function createBotOptimisticSend(options: CreateBotOptimisticSendOptions) {
  const [optimisticMessages, setOptimisticMessages] = createSignal<OptimisticBotMessageEntry[]>([]);
  const [optimisticRuns, setOptimisticRuns] = createSignal<OptimisticRunStub[]>([]);
  const [sendError, setSendError] = createSignal<unknown>();
  const reconciledIds = createReconciledOptimisticIdTracker();
  const access = useChatSendAccess();
  createEffect(access, (key, previous) => {
    if (previous === undefined || key === previous) return;
    setOptimisticMessages([]);
    setOptimisticRuns([]);
    setSendError(undefined);
  });
  const pendingNewSessionByBot = new Map<string, Promise<string | undefined>>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;

  onCleanup(() => {
    disposed = true;
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
  });

  function scheduleCleanup(delayMs: number, fn: () => void) {
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      if (!disposed) fn();
    }, delayMs);
    activeTimers.add(timer);
  }

  const transcript = createMemo(() =>
    mergeOptimisticBotMessages({
      persisted: options.persistedTranscript(),
      optimistic: optimisticMessages(),
      botId: options.botId(),
      sessionId: options.sessionId(),
    }),
  );

  // Prune optimistic entries once authoritative `conversations.page` confirms them.
  createEffect(
    () => options.persistedTranscript(),
    (persisted) => {
      const current = untrack(optimisticMessages);
      if (current.length === 0) return;
      const next = current.filter((entry) => !isOptimisticBotEntryPersisted(entry, persisted));
      if (next.length !== current.length) setOptimisticMessages(next);
    },
  );

  // Prune synthetic optimistic run stubs once authoritative `runs.list` includes them.
  createEffect(
    () => options.authoritativeRuns(),
    (authoritative) => {
      const current = untrack(optimisticRuns);
      if (current.length === 0 || !authoritative) return;
      const ids = new Set(authoritative.map((r) => r.id));
      const next = current.filter((stub) => !ids.has(stub.run.id));
      if (next.length !== current.length) setOptimisticRuns(next);
    },
  );

  function mergeRuns(authoritative: readonly Run[]): Run[] {
    return mergeOptimisticRunStubs(authoritative, optimisticRuns());
  }

  function isSettledOptimisticMessage(messageId: string): boolean {
    return reconciledIds.has(messageId);
  }

  function clearSendError(): void {
    setSendError(undefined);
  }

  async function send(
    messageText: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
    composerControl?: BotComposerSendControl,
    independent = false,
  ): Promise<boolean> {
    if (disposed) return false;
    const extraRefs = independent ? [] : (options.extraContextRefs?.() ?? []);
    const mergedContextRefs: StructuredContextRef[] = [];
    const seenContextRefKeys = new Set<string>();
    for (const ref of [...(contextRefs ?? []), ...extraRefs]) {
      const key = `${ref.kind}:${ref.id}`;
      if (seenContextRefKeys.has(key)) continue;
      seenContextRefKeys.add(key);
      mergedContextRefs.push(ref);
    }
    if (
      (!messageText.trim() && !attachmentIds.length && mergedContextRefs.length === 0) ||
      options.isArchived() ||
      options.isBurningAnnotations()
    ) {
      return false;
    }

    const accessAtSend = access();
    const scopedProjectId = options.projectId?.();
    const sameHost = () => access() === accessAtSend;
    const botIdAtSend = options.botId();
    const sessionIdAtSend = options.sessionId();
    const pendingKey = JSON.stringify([accessAtSend, scopedProjectId, botIdAtSend]);
    const sessionKeyAtSend = `${botIdAtSend}:${sessionIdAtSend ?? ''}`;
    const replySnapshot = independent ? undefined : options.replyTo();
    const replyId = replySnapshot?.id;
    const versionAtSend = options.projectDraft?.version();
    const draftSnapshot = options.draft();
    const attachmentsSnapshot = independent ? [] : options.stagedAttachments();
    const annotationsSnapshot = options.stagedAnnotations();
    const surfaceBlocksSnapshot = collectA2uiBlocksFromMessages(transcript());

    setSendError(undefined);
    let finalIds = attachmentIds;
    try {
      if (!independent) finalIds = await options.resolveAttachmentsWithBurnIn(attachmentIds);
    } catch {
      options.onAnnotationBurnFailed();
      return false;
    }

    if (disposed || !sameHost() || botIdAtSend !== options.botId() || sessionIdAtSend !== options.sessionId())
      return false;
    if (!independent && options.projectDraft?.version() !== versionAtSend) return false;
    const clientReqId = requestId();
    const optimisticEntry = createOptimisticBotMessageEntry({
      botId: botIdAtSend,
      sessionId: sessionIdAtSend,
      requestId: clientReqId,
      text: messageText,
      attachments: attachmentsSnapshot,
      replyTo: replySnapshot,
      language: options.language(),
      surfaceBlocks: surfaceBlocksSnapshot,
    });
    const activeRunAtSend = options.activeRun();
    const isDirectAskUserCandidate = Boolean(
      options.hasPendingAskUser?.() && !replySnapshot && finalIds.length === 0 && mergedContextRefs.length === 0,
    );
    const willQueueOptimistically = Boolean(sessionIdAtSend && activeRunAtSend && !isDirectAskUserCandidate);
    const optimisticQueuedRunId = willQueueOptimistically ? makeOptimisticRunId(clientReqId) : undefined;
    const directReplyOptimisticEntry =
      isDirectAskUserCandidate && activeRunAtSend
        ? { ...optimisticEntry, message: { ...optimisticEntry.message, runId: activeRunAtSend.id } }
        : optimisticEntry;

    // Append immediately on Frame 0 so Relay RTT never freezes the UI:
    // - While a turn is actively running, project the follow-up into `ComposerQueueCollar`
    //   instead of inserting a user bubble ahead of the streaming assistant reply.
    // - When idle (or answering an inline `ask_user` prompt), append directly into the transcript.
    if (willQueueOptimistically && optimisticQueuedRunId && sessionIdAtSend) {
      const queuedStub = buildOptimisticBotRunStub({
        botId: botIdAtSend,
        sessionId: sessionIdAtSend,
        runId: optimisticQueuedRunId,
        requestId: clientReqId,
        text: messageText,
        queued: true,
      });
      setOptimisticRuns((prev) => [...prev.filter((item) => item.run.id !== queuedStub.run.id), queuedStub]);
    } else {
      setOptimisticMessages((prev) => [...prev, directReplyOptimisticEntry]);
    }
    options.projectDraft?.firstSession?.start();
    const restoreProject = independent ? undefined : options.projectDraft?.clearForSend(composerControl?.clearExtras);
    if (!independent && !restoreProject) {
      options.setDraft('');
      options.setStagedAttachments([]);
      options.setStagedAnnotations({});
      options.setReplyTo(undefined);
      composerControl?.clearExtras();
      options.onBeforeSendClear?.();
    }
    options.pinToBottom();

    // Serialize concurrent sends in a brand-new session (`sessionId === undefined`) so fast follow-up
    // messages share the first send's newly created session rather than splitting into two sessions.
    let effectiveSessionId = sessionIdAtSend;
    let resolveOwnNewSession: ((sid: string | undefined) => void) | undefined;
    let ownNewSessionPromise: Promise<string | undefined> | undefined;
    if (!effectiveSessionId) {
      const inflight = pendingNewSessionByBot.get(pendingKey);
      if (inflight) {
        effectiveSessionId = await inflight;
        // This message has already been submitted and optimistically cleared. Navigation
        // must not drop it, but never dispatch a queued request under different access.
        if (!sameHost()) return false;
        if (!disposed && effectiveSessionId) {
          setOptimisticMessages((prev) =>
            prev.map((entry) =>
              entry.localId === optimisticEntry.localId ? { ...entry, sessionId: effectiveSessionId } : entry,
            ),
          );
        }
      }
      if (!effectiveSessionId) {
        ownNewSessionPromise = new Promise<string | undefined>((resolve) => {
          resolveOwnNewSession = resolve;
        });
        pendingNewSessionByBot.set(pendingKey, ownNewSessionPromise);
      }
    }

    try {
      const result = await invoke<{
        sessionId: string;
        messageId?: string;
        runId?: string;
        queued?: boolean;
        resolvedAttentionId?: string;
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }>('conversations.send', {
        botId: botIdAtSend,
        sessionId: effectiveSessionId,
        requestId: clientReqId,
        text: messageText,
        ...(!effectiveSessionId && scopedProjectId ? { projectId: scopedProjectId } : {}),
        ...(finalIds.length ? { attachmentIds: finalIds } : {}),
        ...(mergedContextRefs.length ? { contextRefs: mergedContextRefs } : {}),
        ...(replyId ? { replyToMessageId: replyId } : {}),
        ...(composerControl?.voiceDictation === true ? { voiceDictation: true } : {}),
        ...(!effectiveSessionId && sessionModelOverride ? { sessionModelOverride } : {}),
      });

      const resolvedSessionId = result.sessionId || effectiveSessionId;
      resolveOwnNewSession?.(resolvedSessionId);
      if (!sameHost()) return true;
      if (!sessionIdAtSend && resolvedSessionId) options.projectDraft?.firstSession?.bind(resolvedSessionId);
      if (disposed) {
        refreshHostScopes(
          result.resolvedAttentionId
            ? [...BOT_SEND_REFRESH_SCOPES, 'attention_requests', 'attention_responses']
            : BOT_SEND_REFRESH_SCOPES,
        );
        return true;
      }

      if (optimisticQueuedRunId) {
        setOptimisticRuns((prev) => prev.filter((item) => item.run.id !== optimisticQueuedRunId));
      }

      const persistedNow = untrack(options.persistedTranscript);
      const settledAsQueued = result.queued === true && !result.resolvedAttentionId;

      if (settledAsQueued) {
        // Host deferred user-message persistence until dequeue: remove any optimistic transcript bubble
        // (covers remote races where another device started a run) and keep an authoritative queued stub.
        setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
        if (result.runId && resolvedSessionId) {
          const authoritativeRunsNow = untrack(options.authoritativeRuns) ?? [];
          if (!authoritativeRunsNow.some((r) => r.id === result.runId)) {
            const stub = buildOptimisticBotRunStub({
              botId: botIdAtSend,
              sessionId: resolvedSessionId,
              runId: result.runId,
              requestId: clientReqId,
              text: messageText,
              queued: true,
            });
            setOptimisticRuns((prev) => [...prev.filter((item) => item.run.id !== stub.run.id), stub]);
            scheduleCleanup(OPTIMISTIC_RUN_TTL_MS + 50, () => {
              setOptimisticRuns((prev) => prev.filter((item) => item.run.id !== stub.run.id));
            });
          }
        }
      } else {
        if (result.messageId) {
          reconciledIds.mark(result.messageId);
        }
        const acceptedEntry: OptimisticBotMessageEntry = {
          ...optimisticEntry,
          status: 'accepted',
          acceptedAt: Date.now(),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          ...(result.messageId ? { serverMessageId: result.messageId } : {}),
          ...(result.runId ? { serverRunId: result.runId } : {}),
        };
        setOptimisticMessages((prev) => {
          const hadEntry = prev.some((entry) => entry.localId === optimisticEntry.localId);
          const next = hadEntry
            ? prev.map((entry) => (entry.localId === optimisticEntry.localId ? acceptedEntry : entry))
            : [...prev, acceptedEntry];
          return next.filter((entry) => !isOptimisticBotEntryPersisted(entry, persistedNow));
        });
        scheduleCleanup(OPTIMISTIC_ACK_TTL_MS + 50, () => {
          setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
        });

        if (result.runId && !result.resolvedAttentionId && resolvedSessionId && options.isRemote()) {
          const authoritativeRunsNow = untrack(options.authoritativeRuns) ?? [];
          if (!authoritativeRunsNow.some((r) => r.id === result.runId)) {
            const currentActive = options.activeRun();
            const hasOtherActive = Boolean(currentActive && currentActive.id !== result.runId);
            const stub = buildOptimisticBotRunStub({
              botId: botIdAtSend,
              sessionId: resolvedSessionId,
              runId: result.runId,
              requestId: clientReqId,
              text: messageText,
              queued: hasOtherActive,
            });
            setOptimisticRuns((prev) => [...prev.filter((item) => item.run.id !== stub.run.id), stub]);
            scheduleCleanup(OPTIMISTIC_RUN_TTL_MS + 50, () => {
              setOptimisticRuns((prev) => prev.filter((item) => item.run.id !== stub.run.id));
            });
          }
        }
      }
      if (resolvedSessionId) {
        clearManualMarkUnreadSuppression('bot', botIdAtSend, resolvedSessionId);
      }
      const stillInOriginalView = options.botId() === botIdAtSend && options.sessionId() === sessionIdAtSend;
      if (stillInOriginalView) {
        options.pinToBottom();
        if (resolvedSessionId && (!independent || resolvedSessionId !== sessionIdAtSend)) {
          options.onSessionResolved?.(
            botIdAtSend,
            resolvedSessionId,
            result.rolledOverFromSessionId
              ? {
                  rolledOverFromSessionId: result.rolledOverFromSessionId,
                  rolloverReason: result.rolloverReason,
                }
              : undefined,
          );
        }
      }
      refreshHostScopes(
        result.resolvedAttentionId
          ? [...BOT_SEND_REFRESH_SCOPES, 'attention_requests', 'attention_responses']
          : BOT_SEND_REFRESH_SCOPES,
      );
      return true;
    } catch (failure) {
      resolveOwnNewSession?.(undefined);
      if (!sameHost()) return false;
      restoreProject?.();
      if (disposed) return false;
      setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
      if (optimisticQueuedRunId) {
        setOptimisticRuns((prev) => prev.filter((item) => item.run.id !== optimisticQueuedRunId));
      }
      setSendError(failure);
      if (
        !independent &&
        !restoreProject &&
        shouldRollbackComposerDraft({
          sessionKeyAtSend,
          currentSessionKey: `${options.botId()}:${options.sessionId() ?? ''}`,
          currentDraft: options.draft(),
          currentAttachmentCount: options.stagedAttachments().length,
          currentTrayRefCount: composerControl && !composerControl.isExtrasClean() ? 1 : 0,
        })
      ) {
        options.setDraft(draftSnapshot);
        if (attachmentsSnapshot.length > 0) options.setStagedAttachments(attachmentsSnapshot);
        if (Object.keys(annotationsSnapshot).length > 0) options.setStagedAnnotations(annotationsSnapshot);
        if (replySnapshot) options.setReplyTo(replySnapshot);
        composerControl?.restoreExtras();
      }
      return false;
    } finally {
      if (ownNewSessionPromise && pendingNewSessionByBot.get(pendingKey) === ownNewSessionPromise) {
        pendingNewSessionByBot.delete(pendingKey);
      }
    }
  }

  return {
    transcript,
    sendError,
    clearSendError,
    mergeRuns,
    isSettledOptimisticMessage,
    send,
    // PDF actions have their own source and never consume or restore the user's pending message.
    sendProjectPrompt: (text: string, source: string) =>
      send(
        text,
        [],
        [{ kind: 'file', id: source, label: source.split('/').pop() || source }],
        undefined,
        undefined,
        true,
      ),
  };
}
