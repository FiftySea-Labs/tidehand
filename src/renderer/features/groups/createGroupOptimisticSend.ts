import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import { invoke, refreshHostScopes, requestId } from '../../app/host';
import { clearManualMarkUnreadSuppression } from '../../app/unread-suppression';
import type { A2uiSurfaceLookupBlock } from '../../shared/execution/a2ui';
import {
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
  displayName: () => string;
  language: () => 'en' | 'zh-CN';
  persistedTranscript: () => readonly GroupMessage[];
  surfaceBlocks: () => readonly A2uiSurfaceLookupBlock[];
  replyTo: () => GroupMessage | undefined;
  setReplyTo: (value: GroupMessage | undefined) => void;
  pinToBottom: () => void;
  onSessionResolved: (groupChatId: string, resolvedSessionId: string) => void;
}

export function createGroupOptimisticSend(options: CreateGroupOptimisticSendOptions) {
  const [optimisticMessages, setOptimisticMessages] = createSignal<OptimisticGroupMessageEntry[]>([]);
  const [sendError, setSendError] = createSignal<unknown>();
  const reconciledIds = createReconciledOptimisticIdTracker();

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
    const groupChatIdAtSend = options.groupChatId();
    const sessionIdAtSend = options.sessionId();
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
    options.setReplyTo(undefined);
    setOptimisticMessages((prev) => [...prev, optimisticEntry]);
    options.pinToBottom();

    try {
      const res = await invoke<{
        groupSessionId: string;
        messageId?: string;
        roundId?: string;
        runIds?: string[];
      }>('groupChats.send', {
        groupChatId: groupChatIdAtSend,
        groupSessionId: sessionIdAtSend,
        requestId: clientReqId,
        text: wireText,
        ...(contextRefs?.length ? { contextRefs } : {}),
        ...(currentReply ? { replyToMessageId: currentReply.id } : {}),
      });
      const resolvedSessionId = res.groupSessionId || sessionIdAtSend;
      if (res.messageId) {
        reconciledIds.mark(res.messageId);
      }
      setOptimisticMessages((prev) =>
        prev.map((entry) =>
          entry.localId === optimisticEntry.localId
            ? {
                ...entry,
                status: 'accepted',
                acceptedAt: Date.now(),
                ...(resolvedSessionId ? { groupSessionId: resolvedSessionId } : {}),
                ...(res.messageId ? { serverMessageId: res.messageId } : {}),
                ...(Array.isArray(res.runIds) ? { serverRunIds: res.runIds } : {}),
              }
            : entry,
        ),
      );
      if (resolvedSessionId) {
        clearManualMarkUnreadSuppression('group', groupChatIdAtSend, resolvedSessionId);
        options.onSessionResolved(groupChatIdAtSend, resolvedSessionId);
      }
      refreshHostScopes(GROUP_SEND_REFRESH_SCOPES);
      return true;
    } catch (failure) {
      setOptimisticMessages((prev) => prev.filter((entry) => entry.localId !== optimisticEntry.localId));
      setSendError(failure);
      if (
        options.groupChatId() === groupChatIdAtSend &&
        options.sessionId() === sessionIdAtSend &&
        !options.replyTo() &&
        currentReply
      ) {
        options.setReplyTo(currentReply);
      }
      return false;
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
