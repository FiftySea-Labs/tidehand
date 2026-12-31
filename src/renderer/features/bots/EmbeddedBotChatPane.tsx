import { deriveTurnNavEntries, type StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { appendPrompt, useProjectChatDraft } from '../../shared/composer/project-chat-draft';
import type { JSX } from '@solidjs/web';
import { isFailedDisplayRun, isSupersededSteerRun, type ControlActionRecord, type Run } from '../../../shared/host';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostScopes,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import {
  resolveSessionLatestReadActivityAt,
  resolveSessionUnreadFlag,
  useForegroundAutoMarkRead,
} from '../../app/unread-suppression';
import { usePreferences } from '../../i18n/preferences';
import { useDocumentVisibleFocused } from '../../shared/useDocumentFocus';
import { useSessionTypingSignal } from './useTypingSignal';
import {
  collectA2uiBlocksFromMessages,
  ensureCardActionMeta,
  formatCardActionDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { AttachmentPreviewModal } from '../../shared/execution/AttachmentPreviewModal';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createDesktopSessionUnreadAnchor } from '../../shared/execution/useDesktopUnreadAnchor';
import { registerActiveChatJumpHandler } from '../../shared/execution/chat-virtual-jump';
import { createVirtualConversationNavAdapter } from '../../shared/execution/conversation-nav-adapter';
import {
  ConversationSharePreviewModal,
  DesktopShareSelectionBar,
} from '../../shared/execution/ConversationShareOverlay';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { TurnDiffModal } from '../../shared/execution/TurnDiffModal';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { toast } from '../../ui/toast';
import type { AttentionItem } from '../operations/live-types';
import type { ModelDirectory } from '../settings/model-types';
import { BotComposer } from './BotComposer';
import { formatCompactTokens } from './ContextGauge';
import { RewindPreviewModal } from './RewindPreviewModal';
import { BotTranscriptBody, type BotTranscriptVirtualHandle } from './page/BotTranscriptBody';
import { ChatLocalFilePreviewHost, createChatLocalFilePreview } from './files/ChatLocalFilePreviewHost';
import { resolveAttachmentsWithBurnIn } from './page/bot-page-actions';
import { clearDraftCropRegion } from '../../shared/execution/annotation-crop-store';
import { createBotConversationShare, findStoppableSessionRun } from './page/createBotConversationShare';
import { BOT_SEND_REFRESH_SCOPES, createBotOptimisticSend } from './page/createBotOptimisticSend';
import { createRemoteBotRunOverlay, mergeRemoteRunOverlay } from './page/createRemoteRunOverlay';
import { hasScopedPendingAskUser, resolveSessionDisplayActiveRun } from './page/session-attention-state';
import { isInternalProactiveReflectionRun, isUserQueuedMessageRun, selectActiveSessionRun } from './queued-run-utils';
import { stopSpeechTts, useSpeechTtsState } from './useSpeechTts';
import type {
  AttachmentMeta,
  Bot,
  Conversation,
  ConversationMessage,
  ConversationPage,
  SteerDeliveryResult,
  TurnChangeSetSummary,
} from './live-types';
import '../../shared/execution/execution.css';
import './bots.css';

export interface EmbeddedChatSlots {
  projectId?: string;
  compactMode?: boolean;
  /** Default false when embedded so secondary/project panes never hijack global jump shortcuts. */
  registerGlobalJump?: boolean;
  minimized?: boolean;
  onProjectNewConversation?: () => void;
  /** Pass empty string '' (e.g. floating windows) to skip overriding main Toast bottom clearance. */
  toastAnchorId?: string;
  extraContextRefs?: () => StructuredContextRef[];
  composerCollarSlot?: JSX.Element;
  quickActionsSlot?: JSX.Element;
  rolloverNoticeSlot?: JSX.Element;
  onSessionResolved?: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}

export interface EmbeddedBotChatPaneProps extends EmbeddedChatSlots {
  bot: Bot;
  botsById?: ReadonlyMap<string, Bot>;
  sessionId?: string;
  /** Optional externally-provided sessions list (avoids duplicate query when wrapped by SecondarySessionPane). */
  sessions?: readonly Conversation[];
  /** Optional externally-provided runs list. */
  runs?: readonly Run[];
  models?: ModelDirectory;
  showSpeechCollar?: boolean;
  onSelectSession?: (sessionId: string) => void;
  onPreviewAttachment?: (attachment: AttachmentMeta, annotate?: boolean) => void;
  onInspectDiff?: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion?: (quote?: string) => void;
  onNotice?: (text: string) => void;
  onRegisterDraftSetter?: (setter: (value: string) => void) => void;
  onRegisterPromptSender?: (sender: (text: string, source: string) => void) => void;
  onRegisterEmptyStateCheck?: (checker: () => boolean) => void;
}

/**
 * Chrome-free embedded 1:1 BOT chat engine reusing the exact main-chat pipeline:
 * `createRemoteBotRunOverlay` (`local_run_event` fast-path), `createBotOptimisticSend`,
 * `BotTranscriptBody`, `InlineAttentionCard`, and `BotComposer`.
 */
export function EmbeddedBotChatPane(props: EmbeddedBotChatPaneProps) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const projectDraft = useProjectChatDraft();
  const queryOptions = projectDraft ? { partition: () => projectDraft.partition } : undefined;
  const [draft, setDraft] = projectDraft?.text ?? createSignal('');
  const [stagedAttachments, setStagedAttachments] = projectDraft?.attachments ?? createSignal<AttachmentMeta[]>([]);
  const [stagedAnnotations, setStagedAnnotations] =
    projectDraft?.annotations ?? createSignal<Record<string, ImageAnnotationItem[]>>({});
  const [burningAnnotations, setBurningAnnotations] = createSignal(false);
  const [replyTo, setReplyTo] = projectDraft?.reply ?? createSignal<ConversationMessage>();
  const [dismissedFailedRunId, setDismissedFailedRunId] = createSignal<string | null>(null);
  const [compactingSessionId, setCompactingSessionId] = createSignal<string>();
  const [localPreview, setLocalPreview] = createSignal<{ attachment: AttachmentMeta; annotate?: boolean }>();
  const [localDiff, setLocalDiff] = createSignal<{ changeSet: TurnChangeSetSummary; initialFile?: string }>();
  const [rewindTarget, setRewindTarget] = createSignal<ConversationMessage>();
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  let virtualHandle: BotTranscriptVirtualHandle | undefined;
  const [olderMessages, setOlderMessages] = createSignal<ConversationMessage[]>([]);
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [loadOlderError, setLoadOlderError] = createSignal<unknown>();
  const [olderNextBeforeSeq, setOlderNextBeforeSeq] = createSignal<number | null | undefined>(undefined);

  const action = createHostAction();
  const stopAction = createHostAction();
  const compactAction = createHostAction();
  const scrollController = createChatScrollController({
    onPinnedChange: setPinnedAtBottom,
    anchorToMessage: (messageId) => virtualHandle?.alignMessageToTop(messageId) ?? false,
  });
  onCleanup(() => scrollController.dispose());

  let inputEl: HTMLElement | undefined;
  let scrollEl: HTMLDivElement | undefined;

  const emitNotice = (msg: string) => {
    if (props.onNotice) props.onNotice(msg);
    else toast.info(msg);
  };

  const ownSessionsQuery = createHostQuery<Conversation[]>(
    'conversations.list',
    () => (props.sessions === undefined ? { botId: props.bot.id, includeArchived: true } : undefined),
    true,
    queryOptions,
  );
  const ownModelsQuery = createHostQuery<ModelDirectory>(
    'models.list',
    () => (props.models === undefined ? {} : undefined),
    false,
  );
  const resolvedSessions = () => props.sessions ?? ownSessionsQuery.data() ?? [];
  const resolvedModels = () => props.models ?? ownModelsQuery.data();
  const activeSessions = createMemo(() => resolvedSessions().filter((s) => !s.archived));
  const defaultChatSessionId = createMemo(
    () => activeSessions().find((s) => !s.purpose || s.purpose === 'chat')?.id ?? activeSessions()[0]?.id,
  );
  const resolvedSessionId = createMemo(() =>
    props.projectId ? props.sessionId : (props.sessionId ?? defaultChatSessionId()),
  );
  const localFilePreview = createChatLocalFilePreview({
    botId: () => props.bot.id,
    sessionId: () => resolvedSessionId(),
    archived: () => Boolean(props.bot.archived),
  });
  const handleOpenLocalPath = (rawPath: string) =>
    props.onOpenLocalPath ? props.onOpenLocalPath(rawPath, props.bot.id) : localFilePreview.openLocalPath(rawPath);
  useSessionTypingSignal({
    botId: () => props.bot.id,
    sessionId: resolvedSessionId,
    draft,
    onMergeAssist: (prompt) => setDraft(prompt),
  });
  const session = createMemo(() => resolvedSessions().find((s) => s.id === resolvedSessionId()));
  const windowFocused = useDocumentVisibleFocused();

  const messages = createHostQuery<ConversationPage>(
    'conversations.page',
    () => (resolvedSessionId() ? { botId: props.bot.id, sessionId: resolvedSessionId(), limit: 50 } : undefined),
    true,
    queryOptions,
  );
  const ownRunsQuery = createHostQuery<Run[]>(
    'runs.list',
    () =>
      props.runs === undefined
        ? {
            botId: props.bot.id,
            ...(resolvedSessionId() ? { sessionId: resolvedSessionId() } : {}),
            limit: 40,
            projection: 'chat',
          }
        : undefined,
    true,
    { ...queryOptions, scopes: ['runs', 'runs:step', 'run_events', 'run_attempts', 'inbox_triage'] },
  );
  const turnChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () => (resolvedSessionId() ? { botId: props.bot.id, sessionId: resolvedSessionId() } : undefined),
    true,
    queryOptions,
  );
  const controlActions = createHostQuery<ControlActionRecord[]>(
    'controlActions.list',
    () => (resolvedSessionId() ? { botId: props.bot.id, sessionId: resolvedSessionId() } : undefined),
    true,
    queryOptions,
  );
  const liveAttentions = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true, queryOptions);

  const rawRuns = createMemo(() => [...(props.runs ?? ownRunsQuery.data() ?? [])]);
  const { remoteLiveByRun } = createRemoteBotRunOverlay({
    botId: () => props.bot.id,
    runs: rawRuns,
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
  });

  const mergedAuthoritativeRuns = createMemo(() => {
    const live = remoteLiveByRun();
    return rawRuns().map((r) => mergeRemoteRunOverlay(r, live[r.id]));
  });

  const persistedTranscript = createMemo(() => {
    const pageItems = messages.data()?.items ?? [];
    const older = olderMessages();
    if (older.length === 0) return [...pageItems].sort((a, b) => a.seq - b.seq);
    const byId = new Map<string, ConversationMessage>();
    for (const item of older) byId.set(item.id, item);
    for (const item of pageItems) byId.set(item.id, item);
    return [...byId.values()].sort((a, b) => a.seq - b.seq);
  });

  const optimisticSend = createBotOptimisticSend({
    botId: () => props.bot.id,
    sessionId: resolvedSessionId,
    projectId: () => props.projectId,
    projectDraft,
    isArchived: () => Boolean(props.bot.archived || session()?.archived),
    isBurningAnnotations: burningAnnotations,
    isRemote: () => remote.isRemote(),
    language,
    persistedTranscript,
    authoritativeRuns: mergedAuthoritativeRuns,
    activeRun: () => activeRun(),
    hasPendingAskUser: () => hasPendingAskUser(),
    draft,
    setDraft,
    stagedAttachments,
    setStagedAttachments,
    stagedAnnotations,
    setStagedAnnotations,
    replyTo,
    setReplyTo,
    resolveAttachmentsWithBurnIn: resolveBurnIn,
    onAnnotationBurnFailed: () => emitNotice(t('desktop.bots.failedToRenderImageAnnotations')),
    pinToBottom: () => {
      unreadAnchor.clearForActiveSession();
      scrollController.pinToBottom();
    },
    extraContextRefs: props.extraContextRefs,
    onSessionResolved: (_botId, nextSessionId, meta) => {
      props.onSessionResolved?.(nextSessionId, meta);
      if (nextSessionId !== props.sessionId) {
        props.onSelectSession?.(nextSessionId);
      }
    },
  });
  const transcript = optimisticSend.transcript;

  const unreadAnchor = createDesktopSessionUnreadAnchor({
    sessionKey: () => {
      const sid = resolvedSessionId();
      return sid ? `${props.bot.id}:${sid}` : undefined;
    },
    session,
    latestReplyAt: () => session()?.lastAssistantMessageAt,
    sessionsLoading: () => props.sessions === undefined && ownSessionsQuery.loading(),
    candidates: () =>
      transcript().map((msg) => ({
        id: msg.id,
        createdAt: msg.createdAt,
        isUnreadCandidate: msg.role === 'assistant' && msg.kind !== 'compaction',
      })),
  });

  useForegroundAutoMarkRead({
    kind: 'bot',
    entityId: () => props.bot.id,
    sessionId: () => (props.minimized ? undefined : resolvedSessionId()),
    unread: () => resolveSessionUnreadFlag(session(), session()?.lastAssistantMessageAt),
    latestReplyAt: () => resolveSessionLatestReadActivityAt(session(), session()?.lastAssistantMessageAt),
    windowFocused,
  });

  const botsMap = createMemo(() => {
    if (props.botsById) return new Map(props.botsById);
    return new Map<string, Bot>([[props.bot.id, props.bot]]);
  });

  const sessionRuns = createMemo(() => {
    const sid = resolvedSessionId();
    if (!sid) return [] as Run[];
    return optimisticSend
      .mergeRuns(mergedAuthoritativeRuns())
      .filter(
        (r) =>
          !isInternalProactiveReflectionRun(r) &&
          r.request.executor.kind === 'bot' &&
          r.request.executor.id === props.bot.id &&
          r.request.target.sessionId === sid,
      )
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const changeSetsByRunId = createMemo(() => new Map((turnChanges.data() ?? []).map((cs) => [cs.runId, cs])));
  const controlActionsByRunId = createMemo(() => {
    const grouped = new Map<string, ControlActionRecord[]>();
    for (const item of controlActions.data() ?? []) {
      const list = grouped.get(item.runId) ?? [];
      list.push(item);
      grouped.set(item.runId, list);
    }
    return grouped;
  });

  const activeRun = () => selectActiveSessionRun(sessionRuns(), activeRunStatuses);
  const displayActiveRun = createMemo(() =>
    resolveSessionDisplayActiveRun(activeRun(), sessionRuns(), liveAttentions.data(), {
      botId: props.bot.id,
      sessionId: resolvedSessionId(),
    }),
  );
  const hasPendingAskUser = createMemo(() =>
    hasScopedPendingAskUser(liveAttentions.data(), sessionRuns(), {
      botId: props.bot.id,
      sessionId: resolvedSessionId(),
    }),
  );
  const queuedRuns = () => {
    const current = activeRun();
    return sessionRuns()
      .filter((r) => isUserQueuedMessageRun(r) && r.id !== current?.id)
      .sort((a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt) || a.createdAt - b.createdAt);
  };
  const latestRun = () => sessionRuns().find((r) => !isSupersededSteerRun(r));
  const inProgress = () => Boolean(activeRun());
  const interim = () => {
    const current = activeRun();
    return current && !transcript().some((m) => m.runId === current.id && m.role === 'assistant') ? current.text : '';
  };
  const lastAssistantMessageId = () => [...transcript()].reverse().find((m) => m.role === 'assistant')?.id;
  const lastUserMessageId = () => [...transcript()].reverse().find((m) => m.role === 'user')?.id;
  const userHistory = createMemo(() =>
    [...transcript()]
      .reverse()
      .filter((m) => m.role === 'user' && m.text.trim())
      .map((m) => m.text),
  );

  const sessionA2uiBlocks = createMemo(() =>
    collectA2uiBlocksFromMessages(
      transcript().map((msg) => ({
        text: msg.text,
        uiBlocks: msg.uiBlocks ?? (msg.runId ? runsById().get(msg.runId)?.uiBlocks : undefined),
      })),
    ),
  );

  const share = createBotConversationShare({
    bot: () => props.bot,
    session,
    sessionId: resolvedSessionId,
    transcript,
    onNotice: emitNotice,
  });

  const navTurns = createMemo(() =>
    deriveTurnNavEntries(
      transcript().map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        kind: message.kind,
        createdAt: message.createdAt,
        steered: message.steered,
        attachmentNames: message.attachments?.map((att) => att.name),
        attachmentCount: message.attachments?.length ?? 0,
      })),
    ),
  );
  const navGuide = createConversationNavGuide({
    sessionKey: () => (resolvedSessionId() ? `${props.bot.id}:${resolvedSessionId()}` : props.bot.id),
    turns: navTurns,
    scrollController,
    adapter: createVirtualConversationNavAdapter({
      resolveIndex: (msgId, fallback) => {
        const vh = virtualHandle;
        if (!vh?.isVirtualized()) return fallback;
        const idx = vh.resolveIndex(msgId);
        return idx >= 0 ? idx : fallback;
      },
      getItemStart: (index) => virtualHandle?.getItemStart(index) ?? null,
      scrollToIndex: (index, opts) => virtualHandle?.scrollToIndex(index, opts),
      onKeepMessageChange: setNavKeepMessageId,
    }),
    refreshKey: () => {
      const items = transcript();
      const tail = items.at(-1);
      return `${items.length}:${inProgress() ? '1' : '0'}:${tail?.id ?? ''}`;
    },
  });

  function isCurrentSessionEmptyForCreation(): boolean {
    const sid = resolvedSessionId();
    const currentSess = session();
    if (currentSess?.archived) return false;
    if (currentSess?.purpose && currentSess.purpose !== 'chat') return false;
    if (activeRun() || queuedRuns().length > 0) return false;
    if (!sid) return true;
    // Never falsely block while messages or session metadata are still loading.
    if (!currentSess || messages.data() === undefined) return false;
    return transcript().length === 0;
  }

  createEffect(
    () => props.onRegisterEmptyStateCheck,
    (register) => {
      register?.(isCurrentSessionEmptyForCreation);
    },
  );

  // Expose draft setter to parent (e.g. ProjectChatPane quick-action prompt templates).
  createEffect(
    () => props.onRegisterDraftSetter,
    (register) => {
      register?.((next: string) => {
        setDraft((prev) => (projectDraft ? appendPrompt(prev, next) : next));
        queueMicrotask(() => inputEl?.focus());
      });
    },
  );

  // Expose direct prompt sender to parent (e.g. PDF Vision Table Extraction).
  createEffect(
    () => props.onRegisterPromptSender,
    (register) => {
      register?.((text: string, source: string) => {
        if (!text.trim() || props.minimized || !source) return;
        void optimisticSend.sendProjectPrompt(text, source);
      });
    },
  );

  // Optionally register global jump handler only when explicitly requested (default: false).
  createEffect(
    () => ({ enabled: props.registerGlobalJump === true, sid: resolvedSessionId() }),
    ({ enabled, sid }) => {
      if (!enabled || !sid) return;
      return registerActiveChatJumpHandler((messageId, opts) => {
        const vh = virtualHandle;
        if (vh?.jumpToMessage(messageId, opts)) return true;
        return false;
      });
    },
  );

  // Project composers remount with a visit-owned draft on every session change.
  createEffect(
    () => JSON.stringify([props.bot.id, resolvedSessionId()]),
    (key, prev) => {
      if (!projectDraft && prev !== undefined && prev !== key) {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        setDismissedFailedRunId(null);
        setOlderMessages([]);
        setOlderNextBeforeSeq(undefined);
        setLoadOlderError(undefined);
        optimisticSend.clearSendError();
        compactAction.clearError();
      }
    },
  );

  createEffect(
    () => {
      const sid = resolvedSessionId();
      const items = transcript();
      const last = items.at(-1);
      const interimLen = interim().length;
      const run = activeRun();
      const latest = latestRun();
      const streamingMarker = run
        ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}:${run.stepNotes?.length ?? 0}:${run.steeredInputs?.length ?? 0}`
        : '';
      const tailChromeMarker = [
        !run && isFailedDisplayRun(latest) ? `err:${latest!.id}` : '',
        hasPendingAskUser() ? 'ask:1' : '',
      ]
        .filter(Boolean)
        .join('|');
      return {
        sessionKey: sid ? `${props.bot.id}:${sid}` : undefined,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
        initialAnchorMessageId: unreadAnchor.unreadDividerMessageId(),
        initialReady: unreadAnchor.initialReady(),
        streaming: Boolean(run || interimLen > 0),
        tailKey: last
          ? `${last.id}:${last.seq}:${interimLen}:${streamingMarker}:${tailChromeMarker}`
          : `interim:${interimLen}:${streamingMarker}:${tailChromeMarker}`,
      };
    },
    (snapshot) => {
      scrollController.update(snapshot);
    },
  );

  const nextBeforeSeq = () => {
    const tracked = olderNextBeforeSeq();
    if (tracked === null) return undefined;
    return tracked ?? messages.data()?.nextBeforeSeq;
  };
  const hasOlder = () => typeof nextBeforeSeq() === 'number';

  async function loadOlderMessages() {
    const sid = resolvedSessionId();
    const beforeSeq = nextBeforeSeq();
    if (!sid || typeof beforeSeq !== 'number' || loadingOlder()) return;
    setLoadingOlder(true);
    setLoadOlderError(undefined);
    try {
      const page = await invoke<ConversationPage>('conversations.page', {
        botId: props.bot.id,
        sessionId: sid,
        beforeSeq,
        limit: 50,
      });
      setOlderMessages((prev) => [...page.items, ...prev]);
      setOlderNextBeforeSeq(typeof page.nextBeforeSeq === 'number' ? page.nextBeforeSeq : null);
    } catch (err) {
      setLoadOlderError(err);
    } finally {
      setLoadingOlder(false);
    }
  }

  async function resolveBurnIn(attachmentIds: string[]): Promise<string[]> {
    setBurningAnnotations(true);
    try {
      return await resolveAttachmentsWithBurnIn({
        botId: props.bot.id,
        attachmentIds,
        annotationsByAttachmentId: stagedAnnotations(),
        invoke,
      });
    } finally {
      setBurningAnnotations(false);
    }
  }

  function compactSession(focus?: string) {
    const sid = resolvedSessionId();
    if (!sid || inProgress() || compactAction.pending() || props.bot.archived || session()?.archived) return;
    setCompactingSessionId(sid);
    void compactAction
      .execute(
        () =>
          invoke<{ beforeTokens?: number; afterTokens?: number }>('conversations.compact', {
            botId: props.bot.id,
            sessionId: sid,
            ...(focus ? { instructions: focus } : {}),
          }),
        (result) => {
          refreshHostViews();
          if (typeof result?.beforeTokens === 'number' && typeof result?.afterTokens === 'number') {
            emitNotice(
              t('desktop.bots.contextCompactedDelta', {
                before: formatCompactTokens(result.beforeTokens),
                after: formatCompactTokens(result.afterTokens),
              }),
            );
          } else {
            emitNotice(t('desktop.bots.contextCompacted'));
          }
        },
      )
      .finally(() => {
        if (compactingSessionId() === sid) setCompactingSessionId(undefined);
      });
  }

  function togglePlanMode() {
    const sid = resolvedSessionId();
    if (!sid || props.bot.archived || session()?.archived) return;
    const nextEnabled = !session()?.planMode;
    void action.execute(
      () =>
        invoke('conversations.setPlanMode', {
          botId: props.bot.id,
          sessionId: sid,
          enabled: nextEnabled,
        }),
      () => {
        refreshHostViews();
        emitNotice(nextEnabled ? t('common.session.planModeOn') : t('common.session.planModeOff'));
      },
    );
  }

  function retryRun(runId: string) {
    if (inProgress() || props.bot.archived || session()?.archived) return;
    void action.execute(
      () =>
        invoke('conversations.retry', {
          botId: props.bot.id,
          runId,
          requestId: requestId(),
        }),
      refreshHostViews,
    );
  }

  async function steer(
    messageText: string,
    attachmentIds: string[],
    options?: { voiceDictation?: true },
  ): Promise<boolean> {
    const sid = resolvedSessionId();
    if (!sid || !messageText.trim() || props.bot.archived || session()?.archived || burningAnnotations()) return false;
    let succeeded = false;
    await action.execute(
      async () => {
        const finalIds = await resolveBurnIn(attachmentIds);
        return invoke<SteerDeliveryResult>('runs.steerActive', {
          botId: props.bot.id,
          sessionId: sid,
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
          ...(options?.voiceDictation === true ? { voiceDictation: true } : {}),
        });
      },
      (res) => {
        succeeded = true;
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        unreadAnchor.clearForActiveSession();
        scrollController.pinToBottom();
        refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
        if (res.delivery === 'steered') {
          emitNotice(t('desktop.bots.steeredActiveTurn2'));
        } else if (res.delivery === 'queued' && res.reason === 'STEER_UNSUPPORTED') {
          emitNotice(t('desktop.bots.engineDoesNotSupportMid'));
        } else if (res.delivery === 'queued') {
          emitNotice(t('desktop.bots.queuedFirstForNextTurn'));
        }
      },
      { refreshScopes: false },
    );
    return succeeded;
  }

  async function handleA2uiAction(
    messageId: string,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    const sid = resolvedSessionId();
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const effectiveCardAction = ensureCardActionMeta(act, summary, cardAction);
    const payloadText = displayText?.trim() || formatCardActionDisplayText(effectiveCardAction);
    const sent = await invoke<{
      sessionId?: string;
      rolledOverFromSessionId?: string;
      rolloverReason?: 'daily_idle' | 'context_threshold';
    }>('conversations.send', {
      botId: props.bot.id,
      sessionId: sid,
      requestId: requestId(),
      text: payloadText,
      cardAction: effectiveCardAction,
      ...(!sid && props.projectId ? { projectId: props.projectId } : {}),
      ...(props.extraContextRefs?.().length ? { contextRefs: props.extraContextRefs() } : {}),
    });
    const nextSid = sent.sessionId ?? sid;
    unreadAnchor.clearForActiveSession();
    scrollController.pinToBottom();
    if (nextSid && !blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        botId: props.bot.id,
        sessionId: sid ?? nextSid,
        messageId,
        blockId,
        actionName: act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary,
        values: act.context,
      }).catch(() => {});
    }
    if (nextSid) {
      props.onSessionResolved?.(
        nextSid,
        sent.rolledOverFromSessionId
          ? { rolledOverFromSessionId: sent.rolledOverFromSessionId, rolloverReason: sent.rolloverReason }
          : undefined,
      );
      if (nextSid !== props.sessionId) props.onSelectSession?.(nextSid);
    }
    refreshHostViews();
  }

  function openAttachmentPreview(att: AttachmentMeta, annotate = false) {
    if (props.onPreviewAttachment) props.onPreviewAttachment(att, annotate);
    else setLocalPreview({ attachment: att, annotate });
  }

  function openDiffModal(changeSet: TurnChangeSetSummary, initialFile?: string) {
    if (props.onInspectDiff) props.onInspectDiff(changeSet, initialFile);
    else setLocalDiff({ changeSet, initialFile });
  }

  const botLiveState = () => {
    const run = displayActiveRun() ?? activeRun();
    if (!run) return 'idle' as const;
    if (run.status === 'waiting_approval' || run.status === 'waiting_input') return 'waiting' as const;
    return 'working' as const;
  };

  return (
    <div class={['embedded-chat-pane', { 'is-compact': Boolean(props.compactMode) }]}>
      <div class="entity-scroll-stage" ref={(el) => navGuide.bindStage(el)}>
        <div
          ref={(el) => {
            scrollEl = el;
            scrollController.attach(el);
            navGuide.bindScroller(el);
          }}
          class="entity-scroll embedded-chat-scroll"
        >
          <Show when={props.rolloverNoticeSlot}>
            <div class="embedded-rollover-slot">{props.rolloverNoticeSlot}</div>
          </Show>

          <BotTranscriptBody
            bot={props.bot}
            botsById={botsMap()}
            session={session()}
            sessionId={resolvedSessionId()}
            splitActive={Boolean(props.compactMode)}
            queryError={messages.error()}
            loading={messages.loading()}
            hasOlder={hasOlder()}
            loadOlderPending={loadingOlder()}
            loadOlderError={loadOlderError()}
            onRetryQueries={() => {
              messages.refresh();
              ownRunsQuery.refresh();
            }}
            onLoadOlder={() => void loadOlderMessages()}
            transcript={transcript()}
            runsById={runsById()}
            changeSetsByRunId={changeSetsByRunId()}
            controlActionsByRunId={controlActionsByRunId()}
            lastUserMessageId={lastUserMessageId()}
            lastAssistantMessageId={lastAssistantMessageId()}
            inProgress={inProgress()}
            interim={interim()}
            activeRun={inProgress() ? (displayActiveRun() ?? activeRun()) : undefined}
            latestRun={latestRun()}
            dismissedFailedRunId={dismissedFailedRunId()}
            botLiveState={botLiveState()}
            isStepCommittedConnection={false}
            starterSending={action.pending()}
            actionPending={action.pending()}
            findMatchSet={new Set<string>()}
            onSendStarterPrompt={(prompt) => void optimisticSend.send(prompt, [])}
            onOpenLocalPath={handleOpenLocalPath}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onReply={(msg) => {
              setReplyTo(msg);
              queueMicrotask(() => inputEl?.focus());
            }}
            onFork={(msg) => {
              const sid = resolvedSessionId();
              if (!sid) return;
              void action.execute(
                () =>
                  invoke<Conversation>('conversations.fork', {
                    botId: props.bot.id,
                    sessionId: sid,
                    fromMessageId: msg.id,
                  }),
                (forked) => {
                  refreshHostViews();
                  props.onSelectSession?.(forked.id);
                  props.onSessionResolved?.(forked.id);
                  emitNotice(t('desktop.bots.forkedInto2', { title: forked.title }));
                },
              );
            }}
            onRewind={(msg) => setRewindTarget(msg)}
            onRetryRun={retryRun}
            onEditResend={(msg, nextText) => {
              const sid = resolvedSessionId();
              if (!sid) return;
              void action.execute(
                () =>
                  invoke('conversations.editAndResend', {
                    botId: props.bot.id,
                    sessionId: sid,
                    messageId: msg.id,
                    text: nextText,
                    requestId: requestId(),
                  }),
                () => {
                  if (useSpeechTtsState()().sessionId === sid) stopSpeechTts();
                  refreshHostViews();
                },
              );
            }}
            onEditFailedUserDraft={(text) => {
              setDraft(text);
              queueMicrotask(() => inputEl?.focus());
            }}
            onDelete={(msg) => {
              const sid = resolvedSessionId();
              if (!sid) return;
              void action.execute(
                () =>
                  invoke('conversations.deleteMessage', {
                    botId: props.bot.id,
                    sessionId: sid,
                    messageId: msg.id,
                    confirmedHighRisk: true,
                  }),
                () => {
                  if (useSpeechTtsState()().messageId === msg.id) stopSpeechTts();
                  refreshHostViews();
                },
              );
            }}
            onPreviewAttachment={(att) => openAttachmentPreview(att, false)}
            onInspectDiff={openDiffModal}
            onSideQuestion={(q) => props.onSideQuestion?.(q)}
            onA2uiAction={handleA2uiAction}
            onSendMessage={(text) => void optimisticSend.send(text, [])}
            onInsertDraft={(text) => {
              setDraft((prev) => (prev ? `${prev}\n${text}` : text));
              queueMicrotask(() => inputEl?.focus());
            }}
            onDismissFailedRun={setDismissedFailedRunId}
            onNotice={emitNotice}
            share={share}
            getScrollElement={() => scrollEl}
            scrollController={scrollController}
            pinnedAtBottom={pinnedAtBottom()}
            navKeepMessageId={navKeepMessageId()}
            unreadDividerMessageId={unreadAnchor.unreadDividerMessageId()}
            hasActiveDecision={hasPendingAskUser()}
            isSettledOptimisticMessage={optimisticSend.isSettledOptimisticMessage}
            onVirtualizerReady={(handle) => {
              virtualHandle = handle;
            }}
          />
        </div>
        <ConversationNavOverlay guide={navGuide} />
      </div>

      <InlineAttentionCard
        sessionRuns={sessionRuns()}
        bot={props.bot}
        lineageScope={{ botId: props.bot.id, sessionId: resolvedSessionId() }}
      />

      <Show when={!share.selectMode()} fallback={<DesktopShareSelectionBar controller={share} />}>
        <BotComposer
          bot={props.bot}
          session={session()}
          projectId={props.projectId}
          showSpeechCollar={props.showSpeechCollar ?? false}
          compactMode={props.compactMode}
          toastAnchorId={props.toastAnchorId}
          composerCollarSlot={props.composerCollarSlot}
          quickActionsSlot={props.quickActionsSlot}
          models={resolvedModels()}
          activeRun={activeRun()}
          pendingAskUser={hasPendingAskUser()}
          queuedRuns={queuedRuns()}
          userHistory={userHistory()}
          draft={draft()}
          setDraft={setDraft}
          stagedAttachments={stagedAttachments()}
          setStagedAttachments={setStagedAttachments}
          stagedAnnotations={stagedAnnotations()}
          onAnnotateAttachment={(att) => openAttachmentPreview(att, true)}
          onRemoveAttachment={(id) => {
            clearDraftCropRegion(id);
            setStagedAttachments((list) => list.filter((item) => item.id !== id));
            setStagedAnnotations((prev) => {
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }}
          replyTo={replyTo()}
          surfaceBlocks={sessionA2uiBlocks()}
          onClearReply={() => setReplyTo(undefined)}
          onSend={optimisticSend.send}
          onSteer={steer}
          onNotice={emitNotice}
          onSideQuestion={props.onSideQuestion}
          onStop={() => {
            const sid = resolvedSessionId();
            const target = sid ? findStoppableSessionRun(sessionRuns(), props.bot.id, sid) : activeRun();
            if (target && target.status !== 'cancelling') {
              void stopAction.execute(() => invoke('runs.cancel', { runId: target.id }), refreshHostViews);
            }
          }}
          onNewConversation={() => {
            if (props.onProjectNewConversation) return props.onProjectNewConversation();
            if (isCurrentSessionEmptyForCreation()) {
              toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
              return;
            }
            void action.execute(
              () =>
                invoke<Conversation>('conversations.create', {
                  botId: props.bot.id,
                  ...(props.projectId ? { projectId: props.projectId } : {}),
                }),
              (created) => {
                refreshHostViews();
                props.onSelectSession?.(created.id);
                props.onSessionResolved?.(created.id);
              },
            );
          }}
          onCompact={compactSession}
          onTogglePlanMode={togglePlanMode}
          compacting={compactAction.pending() && compactingSessionId() === resolvedSessionId()}
          planMode={Boolean(session()?.planMode)}
          onPreviewAttachment={(att) => openAttachmentPreview(att, false)}
          inputRef={(el) => {
            inputEl = el;
          }}
          pending={action.pending() || burningAnnotations()}
          error={optimisticSend.sendError() ?? action.error() ?? compactAction.error()}
        />
      </Show>

      <Show when={localPreview()} keyed>
        {(target) => {
          const isDraft = stagedAttachments().some((item) => item.id === target.attachment.id);
          return (
            <AttachmentPreviewModal
              botId={props.bot.id}
              attachment={target.attachment}
              initialAnnotate={target.annotate}
              isDraftAttachment={isDraft}
              initialAnnotations={isDraft ? stagedAnnotations()[target.attachment.id] : undefined}
              onSaveDraftAnnotations={(attId, items) => setStagedAnnotations((prev) => ({ ...prev, [attId]: items }))}
              onClose={() => setLocalPreview(undefined)}
            />
          );
        }}
      </Show>

      <Show when={localDiff()} keyed>
        {(target) => (
          <Show when={resolvedSessionId()}>
            {(sid) => (
              <TurnDiffModal
                botId={props.bot.id}
                sessionId={sid()}
                changeSet={target.changeSet}
                initialFile={target.initialFile}
                onClose={() => setLocalDiff(undefined)}
              />
            )}
          </Show>
        )}
      </Show>

      <Show when={rewindTarget()} keyed>
        {(target) => (
          <Show when={resolvedSessionId()}>
            {(sid) => (
              <RewindPreviewModal
                botId={props.bot.id}
                sessionId={sid()}
                message={target}
                onClose={() => setRewindTarget(undefined)}
                onCompleted={(res) => {
                  setRewindTarget(undefined);
                  setDraft(res.targetMessageText);
                  refreshHostViews();
                  emitNotice(
                    res.revertedFileCount > 0
                      ? t('desktop.bots.rewoundMessageSAndReverted', {
                          removedMessageCount: res.removedMessageCount,
                          revertedFileCount: res.revertedFileCount,
                        })
                      : t('desktop.bots.rewoundMessageS', { removedMessageCount: res.removedMessageCount }),
                  );
                }}
              />
            )}
          </Show>
        )}
      </Show>

      <ConversationSharePreviewModal controller={share} />
      <ChatLocalFilePreviewHost controller={localFilePreview} />
    </div>
  );
}
