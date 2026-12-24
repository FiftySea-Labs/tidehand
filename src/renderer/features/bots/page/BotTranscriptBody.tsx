import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { hasVisibleRunActivity } from '@tidehand/composer-kit';
import {
  deriveMessageTriggerMeta,
  groupConsecutiveAutomatedMessages,
  normalizeMessageTriggerMeta,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ControlActionRecord, Run } from '../../../../shared/host';
import { go, href } from '../../../app/navigation';
import { createHostAction, HostFailure, invoke, refreshHostScopes } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { canSwitchBotModelForHost } from '../../../app/remote-privilege-gates';
import { useI18n, usePreferences } from '../../../i18n/preferences';
import {
  collectA2uiBlocksFromMessages,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../../shared/execution/a2ui';
import type { ChatScrollController } from '../../../shared/execution/chat-scroll';
import {
  jumpToVirtualizedMessage,
  registerActiveChatJumpHandler,
  type ChatMessageJumpOptions,
} from '../../../shared/execution/chat-virtual-jump';
import {
  calculateChatScrollMargin,
  createChatVirtualizer,
  estimateChatMessageHeight,
} from '../../../shared/execution/createChatVirtualizer';
import { ChatTurnErrorCard } from '../../../shared/execution/ChatTurnErrorCard';
import type { DesktopConversationShareController } from '../../../shared/execution/ConversationShareOverlay';
import { resolveDesktopFailedTurnEditableUserMessage } from '../../../shared/execution/failedTurnRecovery';
import type { ModelSetupBannerMode } from './bot-page-actions';
import { persistFailedTurnDismiss } from './dismissFailedBotTurn';
import { Action, Empty } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading } from '../../../ui/live';
import { firstReply, hasIlluminatedFirstReply, illuminateFirstReply } from '../../onboarding/first-visit';
import { Coast } from '../../onboarding/Coast';
import { Avatar } from '../Avatar';
import { MessageItem } from '../MessageItem';
import type { AttachmentMeta, Bot, Conversation, ConversationMessage, TurnChangeSetSummary } from '../live-types';
import {
  createDesktopBotRunStreamHold,
  deterministicRunMessageId,
  isDeliverableSettledRun,
  orderBotTranscriptByTurnAnchor,
  projectBotTranscriptWithStream,
  type UnifiedBotTranscriptItem,
} from './transcript-stream-projection';

export interface BotTranscriptVirtualHandle {
  isVirtualized: () => boolean;
  resolveIndex: (messageId: string) => number;
  getItemStart: (index: number) => number | undefined;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  jumpToMessage: (messageId: string, options?: ChatMessageJumpOptions) => boolean;
  reconcileAfterReclaim: () => void;
  notifyScrollElementChanged: () => void;
}

export interface BotTranscriptBodyProps {
  bot: Bot;
  botsById: Map<string, Bot>;
  session?: Conversation;
  sessionId?: string;
  splitActive: boolean;
  queryError: unknown;
  loading: boolean;
  hasOlder: boolean;
  loadOlderPending: boolean;
  loadOlderError: unknown;
  onRetryQueries: () => void;
  onLoadOlder: () => void;
  transcript: ConversationMessage[];
  runsById: Map<string, Run>;
  changeSetsByRunId: Map<string, TurnChangeSetSummary>;
  controlActionsByRunId: Map<string, ControlActionRecord[]>;
  lastUserMessageId?: string;
  lastAssistantMessageId?: string;
  inProgress: boolean;
  interim: string;
  activeRun?: Run;
  latestRun?: Run;
  dismissedFailedRunId: string | null;
  botLiveState: AvatarLiveState;
  isStepCommittedConnection: boolean;
  starterSending: boolean;
  actionPending: boolean;
  findMatchSet: Set<string>;
  activeMatchId?: string;
  onSendStarterPrompt: (prompt: string) => void;
  onReply: (message: ConversationMessage) => void;
  onFork: (message: ConversationMessage) => void;
  onRewind: (message: ConversationMessage) => void;
  onRetryRun: (runId: string) => void;
  onEditResend: (message: ConversationMessage, nextText: string) => void;
  onEditFailedUserDraft: (text: string) => void;
  onDelete: (message: ConversationMessage) => void;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onInspectDiff: (cs: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion: (quote?: string) => void;
  onA2uiAction: (
    messageId: string,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => Promise<void>;
  onSendMessage: (text: string) => void;
  onOpenMemoryPanel?: () => void;
  onInsertDraft: (text: string) => void;
  onDismissFailedRun: (runId: string) => void;
  onNotice: (text: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  modelSetupBannerMode?: ModelSetupBannerMode;
  share?: DesktopConversationShareController;
  onStepsCollapse?: () => void;
  getScrollElement?: () => HTMLElement | undefined;
  scrollController?: ChatScrollController;
  pinnedAtBottom?: boolean;
  navKeepMessageId?: string | null;
  hasActiveDecision?: boolean;
  centeredEmptyStage?: boolean;
  isSettledOptimisticMessage?: (messageId: string) => boolean;
  onVirtualizerReady?: (handle: BotTranscriptVirtualHandle | undefined) => void;
}

export function BotTranscriptBody(props: BotTranscriptBodyProps) {
  const wasLitOnVisit = createMemo(() => (props.session?.id ? hasIlluminatedFirstReply(props.session.id) : false));
  const firstResult = createMemo(() => {
    const receipt = firstReply();
    if (
      !receipt ||
      props.bot.id !== receipt.botId ||
      props.session?.id !== receipt.sessionId ||
      props.inProgress ||
      props.bot.archived ||
      props.session.archived
    )
      return;
    const run = props.latestRun;
    const last = props.transcript.at(-1);
    const assistantMessages = props.transcript.filter((msg) => msg.role === 'assistant');
    const isFirstRun =
      run?.id === receipt.runId ||
      run?.request.origin?.retryOf === receipt.runId ||
      run?.request.origin?.onboardingTextOnly === true;
    if (
      isFirstRun &&
      run?.status === 'succeeded' &&
      assistantMessages.length === 1 &&
      last?.role === 'assistant' &&
      last.runId === run.id &&
      last.text.trim()
    ) {
      if (!receipt.weekly && wasLitOnVisit()) return;
      return receipt;
    }
  });
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const { formatError } = useI18n();
  const resetRetryAction = createHostAction();

  const streamHold = createDesktopBotRunStreamHold({
    sessionKey: () => (props.sessionId ? `${props.bot.id}:${props.sessionId}` : props.bot.id),
    activeRun: () => (props.inProgress ? props.activeRun : undefined),
    runsById: () => props.runsById,
    transcript: () => props.transcript,
  });

  const unifiedItems = createMemo<ReturnType<typeof projectBotTranscriptWithStream>>((prev) =>
    projectBotTranscriptWithStream({
      transcript: props.transcript,
      runsById: props.runsById,
      activeRun: props.inProgress ? props.activeRun : undefined,
      interim: props.interim,
      heldRun: streamHold.heldRun(),
      streamedRunIds: streamHold.streamedRunIds,
      previous: prev,
    }),
  );

  const effectiveLastAssistantId = createMemo(() => {
    const items = unifiedItems();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.message.role === 'assistant') return items[i]!.id;
    }
    return props.lastAssistantMessageId;
  });

  const itemIndexById = createMemo(() => {
    const map = new Map<string, number>();
    const items = unifiedItems();
    for (let i = 0; i < items.length; i += 1) {
      map.set(items[i]!.id, i);
    }
    return map;
  });

  const itemById = createMemo(() => {
    const map = new Map<string, UnifiedBotTranscriptItem>();
    const items = unifiedItems();
    for (let i = 0; i < items.length; i += 1) {
      map.set(items[i]!.id, items[i]!);
    }
    return map;
  });

  const [pinnedJumpId, setPinnedJumpId] = createSignal<string | undefined>(undefined);
  const [scrollMargin, setScrollMargin] = createSignal(0);
  let virtualRootEl: HTMLDivElement | undefined;
  let pinClearTimer: ReturnType<typeof setTimeout> | undefined;

  function pinJumpTarget(id: string | undefined) {
    if (pinClearTimer) {
      clearTimeout(pinClearTimer);
      pinClearTimer = undefined;
    }
    setPinnedJumpId(id);
    if (id) {
      pinClearTimer = setTimeout(() => {
        pinClearTimer = undefined;
        setPinnedJumpId((cur) => (cur === id ? undefined : cur));
      }, 2500);
    }
  }

  onCleanup(() => {
    if (pinClearTimer) clearTimeout(pinClearTimer);
  });

  const keptIndexes = createMemo(() => {
    const items = unifiedItems();
    if (items.length === 0) return [] as number[];
    const idxById = itemIndexById();
    const kept = new Set<number>();
    const addId = (id: string | null | undefined) => {
      if (!id) return;
      const idx = idxById.get(id);
      if (idx !== undefined) kept.add(idx);
    };

    // Pin turn-top-anchor user prompt and active streaming rows.
    addId(props.scrollController?.getTurnAnchorId());
    if (props.inProgress) {
      addId(props.lastUserMessageId);
    }
    addId(props.activeMatchId);
    addId(props.navKeepMessageId);
    addId(pinnedJumpId());
    if (props.hasActiveDecision) {
      addId(effectiveLastAssistantId());
    }

    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i]!;
      if (entry.streaming || entry.run?.status === 'waiting_approval' || entry.run?.status === 'waiting_input') {
        kept.add(i);
      }
    }
    return [...kept];
  });

  const virtualizer = createChatVirtualizer<HTMLElement, HTMLDivElement>({
    count: () => unifiedItems().length,
    getScrollElement: () => props.getScrollElement?.() ?? null,
    estimateSize: (index) => {
      const entry = unifiedItems()[index];
      if (!entry) return 120;
      const msg = entry.message;
      const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : 'compaction';
      return estimateChatMessageHeight({
        role,
        textLength: msg.text.length,
        attachmentCount: msg.attachments?.length ?? 0,
        uiBlockCount: msg.uiBlocks?.length ?? entry.run?.uiBlocks?.length ?? 0,
        hasSteps: hasVisibleRunActivity({
          reasoning: entry.run?.reasoning,
          steps: entry.run?.steps,
          stepNotes: entry.run?.stepNotes,
        }),
      });
    },
    getItemKey: (index) => unifiedItems()[index]?.id ?? `row:${index}`,
    scrollMargin,
    keptIndexes,
    stickToLatest: () => props.pinnedAtBottom !== false,
    adjustScrollTop: props.scrollController
      ? (computeNextTop) => props.scrollController!.adjustScrollTopProgrammatically(computeNextTop)
      : undefined,
  });

  function syncScrollMargin() {
    const scroller = props.getScrollElement?.();
    if (!scroller || !virtualRootEl) {
      setScrollMargin(0);
      return;
    }
    setScrollMargin(calculateChatScrollMargin(scroller, virtualRootEl));
  }

  createEffect(
    () =>
      [
        virtualizer.isVirtualized(),
        props.hasOlder,
        props.loading,
        props.modelSetupBannerMode,
        props.splitActive,
      ] as const,
    () => {
      queueMicrotask(syncScrollMargin);
    },
  );

  const virtualHandle: BotTranscriptVirtualHandle = {
    isVirtualized: () => virtualizer.isVirtualized(),
    resolveIndex: (messageId) => itemIndexById().get(messageId) ?? -1,
    getItemStart: (index) => virtualizer.itemStart(index),
    scrollToIndex: (index, options) => virtualizer.scrollToIndex(index, options),
    jumpToMessage: (messageId, options) =>
      jumpToVirtualizedMessage({
        scroller: props.getScrollElement?.(),
        messageId,
        index: itemIndexById().get(messageId) ?? -1,
        isVirtualized: virtualizer.isVirtualized(),
        pinMessageId: pinJumpTarget,
        scrollToIndex: (idx, scrollOpts) => virtualizer.scrollToIndex(idx, scrollOpts),
        unpinForNavigation: () => props.scrollController?.unpinForNavigation(),
        highlight: options?.highlight,
        behavior: options?.behavior,
      }),
    reconcileAfterReclaim: () => {
      const valid = new Set(unifiedItems().map((item) => item.id));
      virtualizer.reconcileAfterReclaim(valid);
    },
    notifyScrollElementChanged: () => {
      virtualizer.notifyScrollElementChanged();
      queueMicrotask(syncScrollMargin);
    },
  };

  props.onVirtualizerReady?.(virtualHandle);
  const unregisterJump = registerActiveChatJumpHandler((messageId, options) =>
    virtualHandle.jumpToMessage(messageId, options),
  );
  onCleanup(() => {
    unregisterJump();
    props.onVirtualizerReady?.(undefined);
  });

  // Extract structural run uiBlocks references separately from `runsById` so streaming text/reasoning
  // deltas never re-scan all N persisted transcript messages inside `sessionA2uiBlocks`.
  const runUiBlocksById = createMemo<ReadonlyMap<string, Run['uiBlocks']>>((prev) => {
    const runs = props.runsById;
    let count = 0;
    let same = prev !== undefined;
    for (const [id, run] of runs) {
      if (run.uiBlocks?.length) {
        count += 1;
        if (same) {
          const prevBlocks = prev!.get(id);
          if (
            !prevBlocks ||
            prevBlocks.length !== run.uiBlocks.length ||
            !prevBlocks.every((item, idx) => item === run.uiBlocks![idx])
          ) {
            same = false;
          }
        }
      }
    }
    if (same && prev && prev.size === count) return prev;
    const next = new Map<string, Run['uiBlocks']>();
    for (const [id, run] of runs) {
      if (run.uiBlocks?.length) next.set(id, run.uiBlocks);
    }
    return next;
  });

  // Derive A2UI lookup blocks solely from persisted transcript entries + structurally-shared
  // run uiBlocks so high-frequency streaming deltas never invalidate user bubble memos.
  const sessionA2uiBlocks = createMemo<ReturnType<typeof collectA2uiBlocksFromMessages>>((prev) => {
    const uiByRun = runUiBlocksById();
    const next = collectA2uiBlocksFromMessages(
      props.transcript.map((message) => ({
        text: message.text,
        uiBlocks: message.uiBlocks ?? (message.runId ? uiByRun.get(message.runId) : undefined),
      })),
    );
    if (
      prev &&
      prev.length === next.length &&
      prev.every((item, idx) => item.surfaceId === next[idx]?.surfaceId && item.messages === next[idx]?.messages)
    ) {
      return prev;
    }
    return next;
  });

  // Separate structural run grouping metadata (request trigger + failed error) from high-frequency
  // streaming text/reasoning deltas so `automatedGrouping` skips O(N) work during active streaming.
  type RunGroupingMeta = { request: Run['request']; failedError?: string };
  const runGroupingMetaById = createMemo<ReadonlyMap<string, RunGroupingMeta>>((prev) => {
    const runs = props.runsById;
    let same = prev !== undefined && prev.size === runs.size;
    if (same) {
      for (const [id, run] of runs) {
        const existing = prev!.get(id);
        const failedError = run.status === 'failed' ? run.error || 'failed' : undefined;
        if (!existing || existing.request !== run.request || existing.failedError !== failedError) {
          same = false;
          break;
        }
      }
    }
    if (same && prev) return prev;
    const next = new Map<string, RunGroupingMeta>();
    for (const [id, run] of runs) {
      next.set(id, {
        request: run.request,
        failedError: run.status === 'failed' ? run.error || 'failed' : undefined,
      });
    }
    return next;
  });

  type StreamGroupingEntry = {
    runId: string;
    request: Run['request'];
    failedError?: string;
    createdAt: number;
    pending: boolean;
  };
  const streamGroupingEntries = createMemo<readonly StreamGroupingEntry[]>((prev) => {
    const active = props.inProgress ? props.activeRun : undefined;
    const held = streamHold.heldRun();
    const next: StreamGroupingEntry[] = [];
    if (held && held.id !== active?.id && isDeliverableSettledRun(held)) {
      next.push({
        runId: held.id,
        request: held.request,
        createdAt: held.startedAt ?? held.createdAt,
        pending: false,
      });
    }
    if (active) {
      next.push({
        runId: active.id,
        request: active.request,
        failedError: active.status === 'failed' ? active.error || 'failed' : undefined,
        createdAt: active.startedAt ?? active.createdAt,
        pending: true,
      });
    }
    if (
      prev &&
      prev.length === next.length &&
      prev.every(
        (entry, idx) =>
          entry.runId === next[idx]!.runId &&
          entry.request === next[idx]!.request &&
          entry.failedError === next[idx]!.failedError &&
          entry.createdAt === next[idx]!.createdAt &&
          entry.pending === next[idx]!.pending,
      )
    ) {
      return prev;
    }
    return next;
  });

  const [expandedAutomatedGroups, setExpandedAutomatedGroups] = createSignal<Set<string>>(new Set());

  // Reset transient per-session disclosure/jump state and reclaim stale virtualizer measurements
  // when reusing `BotPage` across BOT or session switches.
  let lastTranscriptScopeKey: string | undefined;
  createEffect(
    () => `${props.bot.id}:${props.sessionId ?? ''}`,
    (scopeKey) => {
      if (lastTranscriptScopeKey === undefined) {
        lastTranscriptScopeKey = scopeKey;
        return;
      }
      if (lastTranscriptScopeKey === scopeKey) return;
      lastTranscriptScopeKey = scopeKey;
      setExpandedAutomatedGroups(new Set<string>());
      pinJumpTarget(undefined);
      queueMicrotask(() => {
        const valid = new Set(unifiedItems().map((item) => item.id));
        virtualizer.reconcileAfterReclaim(valid);
      });
    },
  );
  const automatedGrouping = createMemo(() => {
    const orderedTranscript = orderBotTranscriptByTurnAnchor(props.transcript);
    const runMeta = runGroupingMetaById();
    const persistedRunIds = new Set<string>();
    const persistedIds = new Set<string>();
    const candidates: Array<{
      id: string;
      role: ConversationMessage['role'];
      kind?: ConversationMessage['kind'];
      trigger?: ReturnType<typeof normalizeMessageTriggerMeta>;
      pending: boolean;
      error?: string;
      createdAt: number;
      runId?: string;
    }> = orderedTranscript.map((msg) => {
      persistedIds.add(msg.id);
      if (msg.role === 'assistant' && msg.runId) persistedRunIds.add(msg.runId);
      const meta = msg.runId ? runMeta.get(msg.runId) : undefined;
      return {
        id: msg.id,
        role: msg.role,
        kind: msg.kind,
        trigger: normalizeMessageTriggerMeta(msg.trigger) ?? deriveMessageTriggerMeta(meta?.request),
        pending: false,
        error: meta?.failedError,
        createdAt: msg.createdAt,
        runId: msg.runId,
      };
    });

    for (const streamEntry of streamGroupingEntries()) {
      const syntheticId = deterministicRunMessageId(streamEntry.runId);
      if (persistedIds.has(syntheticId) || persistedRunIds.has(streamEntry.runId)) continue;
      const targetMsgId =
        typeof streamEntry.request.input?.messageId === 'string' && streamEntry.request.input.messageId.trim()
          ? streamEntry.request.input.messageId.trim()
          : undefined;
      let lastTurnUserIdx = -1;
      for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i]!;
        if (c.role !== 'user') continue;
        if ((targetMsgId && c.id === targetMsgId) || c.runId === streamEntry.runId) lastTurnUserIdx = i;
      }
      const syntheticCandidate = {
        id: syntheticId,
        role: 'assistant' as const,
        trigger: deriveMessageTriggerMeta(streamEntry.request),
        pending: streamEntry.pending,
        error: streamEntry.failedError,
        createdAt: streamEntry.createdAt,
        runId: streamEntry.runId,
      };
      if (lastTurnUserIdx >= 0 && lastTurnUserIdx + 1 < candidates.length) {
        candidates.splice(lastTurnUserIdx + 1, 0, syntheticCandidate);
      } else {
        candidates.push(syntheticCandidate);
      }
    }

    const grouped = groupConsecutiveAutomatedMessages(candidates);
    const groupByHeadId = new Map<string, { groupId: string; count: number }>();
    const hiddenMemberIds = new Set<string>();
    const expanded = expandedAutomatedGroups();
    for (const entry of grouped) {
      if (entry.kind !== 'automated_collapsed_group') continue;
      const head = entry.messages[0];
      if (!head) continue;
      groupByHeadId.set(head.id, { groupId: entry.groupId, count: entry.messages.length });
      if (!expanded.has(entry.groupId)) {
        for (const m of entry.messages) hiddenMemberIds.add(m.id);
      }
    }
    return { groupByHeadId, hiddenMemberIds };
  });

  const toggleAutomatedGroup = (groupId: string) => {
    setExpandedAutomatedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const renderMessageItem = (item: () => UnifiedBotTranscriptItem) => {
    const groupMeta = () => automatedGrouping().groupByHeadId.get(item().id);
    const isHiddenInCollapsedGroup = () =>
      automatedGrouping().hiddenMemberIds.has(item().id) && !props.findMatchSet.has(item().id);
    return (
      <>
        <Show when={groupMeta()}>
          {(meta) => (
            <button
              type="button"
              class="text-link automated-group-rail"
              onClick={() => toggleAutomatedGroup(meta().groupId)}
            >
              {t('desktop.operations.scheduleQuietGroupSummary', { count: meta().count })}
            </button>
          )}
        </Show>
        <Show when={!isHiddenInCollapsedGroup()}>
          <MessageItem
            bot={props.bot}
            botsById={props.botsById}
            sessionId={props.sessionId}
            message={item().message}
            sessionA2uiBlocks={item().message.role === 'user' ? sessionA2uiBlocks() : undefined}
            run={item().run}
            streaming={item().streaming}
            settledFromStream={item().settledFromStream}
            settledFromOptimistic={
              item().message.role === 'user' ? Boolean(props.isSettledOptimisticMessage?.(item().id)) : false
            }
            botLiveState={props.botLiveState}
            isStepCommittedConnection={props.isStepCommittedConnection}
            turnChangeSet={
              !item().streaming && item().message.role === 'assistant' && item().message.runId
                ? props.changeSetsByRunId.get(item().message.runId!)
                : undefined
            }
            controlActions={
              !item().streaming && item().message.role === 'assistant' && item().message.runId
                ? props.controlActionsByRunId.get(item().message.runId!)
                : undefined
            }
            isLastUser={item().id === props.lastUserMessageId}
            isLatestAssistant={item().id === effectiveLastAssistantId()}
            busy={props.inProgress}
            archived={props.bot.archived || props.session?.archived}
            searchHit={!item().streaming && props.findMatchSet.has(item().id)}
            searchActive={!item().streaming && props.activeMatchId === item().id}
            onReply={props.onReply}
            onFork={props.onFork}
            onRewind={props.onRewind}
            onRetry={props.onRetryRun}
            onEditResend={props.onEditResend}
            onDelete={props.onDelete}
            onPreviewAttachment={props.onPreviewAttachment}
            onInspectDiff={props.onInspectDiff}
            onSideQuestion={props.onSideQuestion}
            onA2uiAction={props.onA2uiAction}
            onMcpAppMessage={props.onSendMessage}
            onReadyContinue={props.onSendMessage}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenMemoryPanel={props.onOpenMemoryPanel}
            onInsertDraft={props.onInsertDraft}
            onSelectSession={(targetSessionId) => go(`bots/${props.bot.id}/${targetSessionId}`)}
            onNotice={props.onNotice}
            shareSelectMode={props.share?.selectMode()}
            shareSelected={props.share?.selectedSet().has(item().id)}
            onToggleShareSelect={props.share?.toggleMessage}
            onShareText={props.share?.shareText}
            onStartShareImage={props.share?.startLongImage}
            onStepsCollapse={props.onStepsCollapse}
          />
        </Show>
      </>
    );
  };

  createEffect(
    () => resetRetryAction.error(),
    (err) => {
      if (!err) return;
      const details = err instanceof HostFailure ? err.details : undefined;
      props.onNotice(formatError(err, details as Parameters<typeof formatError>[1]).message);
    },
  );

  return (
    <>
      <Show when={props.modelSetupBannerMode && props.modelSetupBannerMode !== 'none'}>
        <div
          class={['cold-start-banner', { 'is-readonly': props.modelSetupBannerMode === 'remote_owner' }]}
          role="status"
        >
          <span class="cold-start-copy">
            <Icon name="cpu" />
            <span>
              {props.modelSetupBannerMode === 'remote_owner'
                ? t('desktop.bots.remoteHostNoModelProvider')
                : t('desktop.bots.connectAnAiModelProvider')}
            </span>
          </span>
          <Show when={props.modelSetupBannerMode === 'local'}>
            <a class="cold-start-link" href={href('settings/models')}>
              <span>{t('desktop.bots.configureModel')}</span>
              <Icon name="next" />
            </a>
          </Show>
        </div>
      </Show>
      <div
        class={['transcript', { 'split-transcript': props.splitActive, 'is-virtualized': virtualizer.isVirtualized() }]}
      >
        <ErrorNotice error={props.queryError} onRetry={props.onRetryQueries} />
        <Loading active={props.loading} />
        <Show when={props.hasOlder}>
          <Action disabled={props.loadOlderPending} onClick={props.onLoadOlder}>
            {t('desktop.bots.loadOlderMessages')}
          </Action>
        </Show>
        <ErrorNotice error={props.loadOlderError} />

        <Show
          when={unifiedItems().length > 0 || props.interim || props.inProgress}
          fallback={
            <Show when={!props.loading}>
              <Show
                when={props.centeredEmptyStage}
                fallback={
                  <Show
                    when={(props.bot.starterPrompts?.length ?? 0) > 0 && !props.bot.archived}
                    fallback={<Empty icon="chat" label={t('desktop.base.noConversation')} />}
                  >
                    <div class="starter-empty">
                      <Avatar bot={props.bot} size="large" state={props.botLiveState} alive hoverWake pokeable />
                      <h2>{props.bot.name}</h2>
                      <div class="starter-prompts" role="group" aria-label={t('desktop.bots.starterPrompts')}>
                        <For each={props.bot.starterPrompts}>
                          {(prompt) => (
                            <button
                              type="button"
                              class="starter-pill"
                              disabled={props.starterSending || props.actionPending}
                              onClick={() => props.onSendStarterPrompt(prompt)}
                            >
                              {prompt}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                }
              >
                <div class="starter-empty">
                  <Avatar bot={props.bot} size="large" state={props.botLiveState} alive hoverWake pokeable />
                  <h2>{props.bot.name}</h2>
                </div>
              </Show>
            </Show>
          }
        >
          <Show
            when={virtualizer.isVirtualized()}
            fallback={
              <For each={unifiedItems()} keyed={(item) => item.id}>
                {(item) => renderMessageItem(item)}
              </For>
            }
          >
            <div
              ref={(el) => {
                virtualRootEl = el;
                queueMicrotask(syncScrollMargin);
              }}
              class="transcript-virtual-list"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              <For each={virtualizer.getVirtualItems()} keyed={(vItem) => vItem.key}>
                {(vItem) => {
                  const resolved = () => itemById().get(String(vItem().key)) ?? unifiedItems()[vItem().index];
                  return (
                    <Show when={resolved()}>
                      {(item) => (
                        <div
                          class="transcript-virtual-row"
                          data-index={vItem().index}
                          ref={(el) => virtualizer.measureElement(el)}
                          style={{
                            transform: `translateY(${Math.max(0, vItem().start - virtualizer.scrollMargin())}px)`,
                          }}
                        >
                          {renderMessageItem(item)}
                        </div>
                      )}
                    </Show>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>

        <Show when={firstResult()}>
          {(result) => (
            <div class="first-reply" ref={(element) => illuminateFirstReply(element, result().sessionId)}>
              <Coast />
              <Show when={result().weekly}>
                <button
                  class="first-link"
                  type="button"
                  onClick={() => go('schedules/new/bot/' + props.bot.id + '/weekly')}
                >
                  <Icon name="calendar" size="sm" />
                  {t('desktop.onboarding.firstRepeat')}
                </button>
              </Show>
            </div>
          )}
        </Show>

        <Show
          when={
            props.latestRun?.error &&
            !props.latestRun?.errorDismissed &&
            !props.inProgress &&
            props.dismissedFailedRunId !== props.latestRun?.id
          }
        >
          <Show when={props.latestRun}>
            {(failed) => {
              const editableUser = () => resolveDesktopFailedTurnEditableUserMessage(failed(), props.transcript);
              return (
                <ChatTurnErrorCard
                  run={failed()}
                  retrying={props.actionPending || resetRetryAction.pending()}
                  hasSessionModelOverride={Boolean(props.session?.modelOverride)}
                  onResetModelAndRetry={
                    props.bot.archived ||
                    props.session?.archived ||
                    !props.session?.id ||
                    !canSwitchBotModelForHost(remote.activeHost(), props.bot, props.session)
                      ? undefined
                      : () => {
                          const sid = props.session!.id;
                          void resetRetryAction.execute(
                            () =>
                              invoke('conversations.setModelOverride', {
                                botId: props.bot.id,
                                sessionId: sid,
                                selection: null,
                              }),
                            () => props.onRetryRun(failed().id),
                            { refreshScopes: ['bot_sessions', 'runs'] },
                          );
                        }
                  }
                  onRetry={
                    props.bot.archived || props.session?.archived ? undefined : () => props.onRetryRun(failed().id)
                  }
                  onEditAndResend={
                    props.bot.archived || props.session?.archived || !editableUser()
                      ? undefined
                      : () => {
                          const target = editableUser();
                          if (target) props.onEditFailedUserDraft(target.text);
                        }
                  }
                  onDismiss={() => {
                    props.onDismissFailedRun(failed().id);
                    persistFailedTurnDismiss(props.session?.id, failed().id);
                  }}
                  onSwitched={() =>
                    refreshHostScopes([
                      'runs',
                      'bot_sessions',
                      'messages',
                      'attention_requests',
                      'model_connections',
                      'models',
                    ])
                  }
                />
              );
            }}
          </Show>
        </Show>
      </div>
    </>
  );
}
