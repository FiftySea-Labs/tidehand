import { useChatSendAccess } from '../../shared/composer/chat-send-access';
import type { ProjectChatDraft } from '../../shared/composer/project-chat-draft';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { invoke, refreshHostScopes, requestId } from '../../app/host';
import { clearManualMarkUnreadSuppression } from '../../app/unread-suppression';
import type { A2uiSurfaceLookupBlock } from '../../shared/execution/a2ui';
import {
  OPTIMISTIC_ACK_TTL_MS,
  type OptimisticGroupMessageEntry,
  createOptimisticGroupMessageEntry,
  createReconciledOptimisticIdTracker,
  isOptimisticGroupEntryPersisted,
  mergeOptimisticGroupMessages,
} from '../bots/page/optimistic-send';
import type { GroupMessage } from './live-types';

export const GROUP_SEND_REFRESH_SCOPES = ['group_messages', 'group_sessions', 'group_rounds', 'runs'] as const;

export interface CreateGroupOptimisticSendOptions {
  groupChatId: () => string;
  sessionId: () => string | undefined;
  projectId?: () => string | undefined;
  projectDraft?: ProjectChatDraft | null;
  displayName: () => string;
  language: () => 'en' | 'zh-CN';
  persistedTranscript: () => readonly GroupMessage[];
  surfaceBlocks: () => readonly A2uiSurfaceLookupBlock[];
  replyTo: () => GroupMessage | undefined;
  setReplyTo: (value: GroupMessage | undefined) => void;
  pinToBottom: () => void;
  extraContextRefs?: () => StructuredContextRef[];
  onSessionResolved: (
    groupChatId: string,
    resolvedSessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
}

export function createGroupOptimisticSend(options: CreateGroupOptimisticSendOptions) {
  const [optimisticMessages, setOptimisticMessages] = createSignal<OptimisticGroupMessageEntry[]>([]);
  const [sendError, setSendError] = createSignal<unknown>();
  const reconciledIds = createReconciledOptimisticIdTracker();
  const access = useChatSendAccess();
  createEffect(access, (key, previous) => {
    if (previous === undefined || key === previous) return;
    setOptimisticMessages([]);

    setSendError(undefined);
  });
  const pendingNewSessionByGroup = new Map<string, Promise<string | undefined>>();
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
    mergeOptimisticGroupMessages({
      persisted: options.persistedTranscript(),
      optimistic: optimisticMessages(),
      groupChatId: options.groupChatId(),
      groupSessionId: options.sessionId(),
    }),
  );

  createEffect(
    () => options.persistedTranscript(),
    (persisted) => {
      const current = untrack(optimisticMessages);
      if (current.length === 0) return;
      const next = current.filter((entry) => !isOptimisticGroupEntryPersisted(entry, persisted));
      if (next.length !== current.length) setOptimisticMessages(next);
    },
  );

  function clearSendError(): void {
    setSendError(undefined);
  }

  async function sendMessage(wireText: string, contextRefs?: StructuredContextRef[]): Promise<boolean> {
    if (disposed) return false;
    const accessAtSend = access();
    const scopedProjectId = options.projectId?.();
    const sameHost = () => access() === accessAtSend;
    const extraRefs = options.extraContextRefs?.() ?? [];
    const mergedContextRefs: StructuredContextRef[] = [];
    const seenKeys = new Set<string>();
    for (const ref of [...(contextRefs ?? []), ...extraRefs]) {
      const key = `${ref.kind}:${ref.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      mergedContextRefs.push(ref);
    }
    const groupChatIdAtSend = options.groupChatId();
    const sessionIdAtSend = options.sessionId();
    const pendingKey = JSON.stringify([accessAtSend, scopedProjectId, groupChatIdAtSend]);
    const currentReply = options.replyTo();
    const clientReqId = requestId();
    const optimisticEntry = createOptimisticGroupMessageEntry({
      groupChatId: groupChatIdAtSend,
      groupSessionId: sessionIdAtSend,
      requestId: clientReqId,
      text: wireText,
      displayName: options.displayName(),
      replyTo: currentReply,
      language: options.language(),
      surfaceBlocks: options.surfaceBlocks(),
    });

    setSendError(undefined);
    options.projectDraft?.firstSession?.start();
    const restoreProject = options.projectDraft?.clearForSend();
    if (!restoreProject) options.setReplyTo(undefined);
    setOptimisticMessages((prev) => [...prev, optimisticEntry]);
    options.pinToBottom();

    // Serialize rapid consecutive sends on a brand-new group session so they share the created session.
    let effectiveSessionId = sessionIdAtSend;
    let resolveOwnNewSession: ((sid: string | undefined) => void) | undefined;
    let ownNewSessionPromise: Promise<string | undefined> | undefined;
    if (!effectiveSessionId) {
      const inflight = pendingNewSessionByGroup.get(pendingKey);
      if (inflight) {
        effectiveSessionId = await inflight;
        if (!sameHost()) return false;
        if (!disposed && effectiveSessionId) {
          setOptimisticMessages((prev) =>
            prev.map((entry) =>
              entry.localId === optimisticEntry.localId ? { ...entry, groupSessionId: effectiveSessionId } : entry,
            ),
          );
        }
      }
      if (!effectiveSessionId) {
        ownNewSessionPromise = new Promise<string | undefined>((resolve) => {
          resolveOwnNewSession = resolve;
        });
        pendingNewSessionByGroup.set(pendingKey, ownNewSessionPromise);
      }
    }

    try {
      const res = await invoke<{
        groupSessionId: string;
        sessionId?: string;
        messageId?: string;
        roundId?: string;
        runIds?: string[];
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }>('groupChats.send', {
        groupChatId: groupChatIdAtSend,
        groupSessionId: effectiveSessionId,
        requestId: clientReqId,
        text: wireText,
        ...(!effectiveSessionId && scopedProjectId ? { projectId: scopedProjectId } : {}),
        ...(mergedContextRefs.length ? { contextRefs: mergedContextRefs } : {}),
        ...(currentReply ? { replyToMessageId: currentReply.id } : {}),
      });
      const resolvedSessionId = res.groupSessionId || res.sessionId || effectiveSessionId;
      resolveOwnNewSession?.(resolvedSessionId);
      if (!sameHost()) return true;
      if (!sessionIdAtSend && resolvedSessionId) options.projectDraft?.firstSession?.bind(resolvedSessionId);
      if (disposed) {
        refreshHostScopes(GROUP_SEND_REFRESH_SCOPES);
        return true;
      }

      if (res.messageId) {
        reconciledIds.mark(res.messageId);
      }
      const persistedNow = untrack(options.persistedTranscript);
      setOptimisticMessages((prev) =>
        prev
          .map((entry) =>
            entry.localId === optimisticEntry.localId
              ? {
                  ...entry,
                  status: 'accepted' as const,
                  acceptedAt: Date.now(),
                  ...(resolvedSessionId ? { groupSessionId: resolvedSessionId } : {}),
                  ...(res.messageId ? { serverMessageId: res.messageId } : {}),
                  ...(Array.isArray(res.runIds) ? { serverRunIds: res.runIds } : {}),
                }
              : entry,
          )
          .filter((entry) => !isOptimisticGroupEntryPersisted(entry, persistedNow)),
      );
      scheduleCleanup(OPTIMISTIC_ACK_TTL_MS + 50, () => {
        setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
      });
      if (resolvedSessionId) {
        clearManualMarkUnreadSuppression('group', groupChatIdAtSend, resolvedSessionId);
      }
      const stillInOriginalView =
        options.groupChatId() === groupChatIdAtSend && options.sessionId() === sessionIdAtSend;
      if (stillInOriginalView) {
        options.pinToBottom();
        if (resolvedSessionId) {
          options.onSessionResolved(
            groupChatIdAtSend,
            resolvedSessionId,
            res.rolledOverFromSessionId
              ? {
                  rolledOverFromSessionId: res.rolledOverFromSessionId,
                  rolloverReason: res.rolloverReason,
                }
              : undefined,
          );
        }
      }
      refreshHostScopes(GROUP_SEND_REFRESH_SCOPES);
      return true;
    } catch (failure) {
      resolveOwnNewSession?.(undefined);
      if (!sameHost()) return false;
      restoreProject?.();
      if (disposed) return false;
      setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
      setSendError(failure);
      if (
        !restoreProject &&
        options.groupChatId() === groupChatIdAtSend &&
        options.sessionId() === sessionIdAtSend &&
        !options.replyTo() &&
        currentReply
      ) {
        options.setReplyTo(currentReply);
      }
      return false;
    } finally {
      if (ownNewSessionPromise && pendingNewSessionByGroup.get(pendingKey) === ownNewSessionPromise) {
        pendingNewSessionByGroup.delete(pendingKey);
      }
    }
  }

  return {
    transcript,
    sendError,
    clearSendError,
    isSettledOptimisticMessage: (messageId: string) => reconciledIds.has(messageId),
    sendMessage,
  };
}
