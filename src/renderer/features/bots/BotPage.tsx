import { resolveBotAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, lazy, Loading as SolidLoading, onCleanup, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { Run } from '../../../shared/host';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostScopes,
  requestId,
} from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canCreateBotSessionForHost, canEditBotAvatarForHost } from '../../app/remote-privilege-gates';
import { matchesAppShortcut } from '../../app/shortcuts';
import { createBotQuickNewSessionController, stageDroppedBotFiles } from './page/useBotQuickNewSession';
import { resolveSessionUnreadFlag, useForegroundAutoMarkRead } from '../../app/unread-suppression';
import { WorkspaceLayout } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast, type ToastTone } from '../../ui/toast';
import type { ModelDirectory } from '../settings/model-types';
import {
  collectA2uiBlocksFromMessages,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createVirtualConversationNavAdapter } from '../../shared/execution/conversation-nav-adapter';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { DesktopShareSelectionBar } from '../../shared/execution/ConversationShareOverlay';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { Avatar } from './Avatar';
import { BotComposer } from './BotComposer';
import { formatCompactTokens } from './ContextGauge';
import {
  consumeComposerHandoff,
  consumeJumpMessageIf,
  OPEN_INSPECTOR_FILES_STORAGE_KEY,
} from '../library/library-helpers';
import type { BotInspectorSubpage, BotInspectorTab } from './BotInspector';
import { useDocumentVisibleFocused } from '../../shared/useDocumentFocus';
import type { BotGroup } from '../groups/live-types';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import type { AttentionItem } from '../operations/live-types';
import {
  deriveBotTranscriptNavTurns,
  groupControlActionsByRunId,
  hasScopedPendingAskUser,
  hasScopedPendingAttention,
  resolveSessionDisplayActiveRun,
} from './page/session-attention-state';
import { isInternalProactiveReflectionRun, selectActiveSessionRun, selectQueuedSessionRuns } from './queued-run-utils';
import { fileToBase64 } from './file-helpers';
import { BotDelegationsStrip } from './page/BotDelegationsStrip';
import { BotFindBar } from './page/BotFindBar';
import { BotInspectorActions, BotInspectorLeading, BotInspectorRailContent } from './page/BotInspectorChrome';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from './files/file-format';
import { useBotInspectorDeepLinkEffect } from './page/bot-inspector-links';
import { BotPageModals } from './page/BotPageModals';
import { BotTranscriptBody, type BotTranscriptVirtualHandle } from './page/BotTranscriptBody';
import { BotTerminalHost } from './page/BotTerminalHost';
import { BotWorkspaceHeaderActions } from './page/BotWorkspaceHeaderActions';
import { createBotConversationShare, findStoppableSessionRun } from './page/createBotConversationShare';
import {
  beginSplitPaneResize,
  BOT_REFRESH_SCOPES,
  consumeJumpSessionIf,
  dispatchBotA2uiAction,
  exportBotSessionMarkdown,
  extractBotUserHistory,
  formatBotCompactNotice,
  reportFocusedBotConversation,
  resolveBotLiveAvatarState,
  findBotTranscriptMatches,
  isStepCommittedSelection,
  resolveAttachmentsWithBurnIn as resolveBurnedAttachments,
  resolveBotModelSetupBannerMode,
  type BotPageProps,
} from './page/bot-page-actions';
import { createRemoteBotRunOverlay, mergeRemoteRunOverlay } from './page/createRemoteRunOverlay';
import {
  createBotOlderPagesReclaim,
  hasNonCollapsedWindowSelection,
  isUncertainSteerError,
  observeHostWidth,
} from './page/older-pages-reclaim';
import { BOT_SEND_REFRESH_SCOPES, createBotOptimisticSend } from './page/createBotOptimisticSend';
import { createBotConversationQueries } from './page/remote-bot-open';
import { BotHeaderSessionCluster } from './page/BotHeaderSessionCluster';
import type { SideQuestionEntry } from './SideQuestionView';
import { consumeBotDraft, useBotDraftVersion } from '../../shared/execution/run-detail/run-detail-utils';
import { stopSpeechTts, useSpeechTtsState } from './useSpeechTts';
import type {
  AsyncBotTaskItem,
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

const SecondarySessionPane = lazy(() => import('./SecondarySessionPane'), { export: 'SecondarySessionPane' });

export function BotPage(props: BotPageProps) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const { sessions, selected, session, messages, turnChanges, controlActions } = createBotConversationQueries(
    remote,
    () => props.bot.id,
    () => props.sessionId,
  );
  const runs = createHostQuery<Run[]>('runs.list', () => ({ botId: props.bot.id, limit: 30 }), true, {
    // Ephemeral local/remote run stream overlays deliver incremental text/reasoning deltas directly;
    // exclude `runs:delta` so active streaming never triggers full `runs.list` IPC refetches.
    scopes: ['runs', 'runs:step', 'run_events', 'run_attempts'],
  });
  const activeDelegations = createHostQuery<AsyncBotTaskItem[]>(
    'botTasks.list',
    () => (selected() ? { botId: props.bot.id, sessionId: selected(), includeTerminal: false } : undefined),
    true,
  );
  const models = createHostQuery<ModelDirectory>('models.list');
  const action = createHostAction();
  const stopAction = createHostAction();
  const compactAction = createHostAction();
  const [compactingSessionId, setCompactingSessionId] = createSignal<string>();
  const loadOlder = createHostAction();
  const [delegationsOpen, setDelegationsOpen] = createSignal(false);

  const [draft, setDraft] = createSignal('');
  const [stagedAttachments, setStagedAttachments] = createSignal<AttachmentMeta[]>([]);
  const [stagedAnnotations, setStagedAnnotations] = createSignal<Record<string, ImageAnnotationItem[]>>({});
  const [burningAnnotations, setBurningAnnotations] = createSignal(false);
  const [replyTo, setReplyTo] = createSignal<ConversationMessage>();
  const canCreateSession = createMemo(() => canCreateBotSessionForHost(remote.activeHost(), props.bot));
  const quickNew = createBotQuickNewSessionController({
    botId: () => props.bot.id,
    hostKey: () => remote.activeHost()?.hostId ?? 'local',
    canCreate: canCreateSession,
    selectedSessionId: selected,
    session,
    inProgress: () => inProgress(),
    queuedCount: () => queuedRuns().length,
    messagesLoaded: () => messages.data() !== undefined,
    transcriptLength: () => transcript().length,
    draft,
    setDraft,
    stagedAttachments,
    setStagedAttachments,
    stagedAnnotations,
    setStagedAnnotations,
    replyTo,
    setReplyTo,
    focusInput: () => input?.focus(),
    showNotice,
    runAction: (fn, onSuccess) => action.execute(fn, onSuccess, { refreshScopes: false }),
    t,
  });
  const [previewTarget, setPreviewTarget] = createSignal<{ attachment: AttachmentMeta; annotate?: boolean }>();
  const [inspectDiff, setInspectDiff] = createSignal<{ changeSet: TurnChangeSetSummary; initialFile?: string }>();
  const [rewindTarget, setRewindTarget] = createSignal<ConversationMessage>();
  const [starterSending, setStarterSending] = createSignal(false);
  const [draggingOver, setDraggingOver] = createSignal(false);
  const [older, setOlder] = createSignal<ConversationMessage[]>([]);
  const [olderCursor, setOlderCursor] = createSignal<number | null>();
  const [inspectorMenuAnchor, setInspectorMenuAnchor] = createSignal<{ x: number; y: number }>();
  const [editing, setEditing] = createSignal(false);
  const [inviteOpen, setInviteOpen] = createSignal(false);
  const [rightRailMode, setRightRailMode] = createSignal<'inspector' | 'side_question'>('inspector');
  const [inspectorTab, setInspectorTab] = createSignal<BotInspectorTab>('overview');
  const [inspectorSubpage, setInspectorSubpage] = createSignal<BotInspectorSubpage>('none');
  const openMemoryPanel = () => {
    setRightRailMode('inspector');
    setInspectorSubpage('none');
    setInspectorTab('memory');
    if (!props.panel.open) props.panel.toggle();
  };
  useBotInspectorDeepLinkEffect({
    botId: () => props.bot.id,
    isPanelOpen: () => props.panel.open,
    togglePanel: () => props.panel.toggle(),
    setRightRailMode,
    setInspectorSubpage,
  });
  const fallbackBots = createHostQuery<Bot[]>('bots.list', () =>
    props.allBots === undefined ? { includeArchived: false } : undefined,
  );
  const activeBots = createMemo<Bot[]>(() =>
    props.allBots ? props.allBots.filter((b) => !b.archived) : (fallbackBots.data() ?? []),
  );
  const botsById = createMemo(
    () => new Map((props.allBots ?? fallbackBots.data() ?? []).map((item) => [item.id, item])),
  );
  const fallbackBotGroups = createHostQuery<BotGroup[]>('botGroups.list', () =>
    props.botGroups === undefined ? {} : undefined,
  );
  const resolvedBotGroups = () => (props.botGroups ? [...props.botGroups] : (fallbackBotGroups.data() ?? []));
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [archiveError, setArchiveError] = createSignal<unknown>();
  const [deleteConfirm, setDeleteConfirm] = createSignal(false);
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal('');
  const [findIndex, setFindIndex] = createSignal(0);
  const [sideEntries, setSideEntries] = createSignal<SideQuestionEntry[]>([]);
  const [sideQuote, setSideQuote] = createSignal<string>();
  const [sidePendingQuestion, setSidePendingQuestion] = createSignal<string>();
  const [workspaceWidth, setWorkspaceWidth] = createSignal(0);
  const [secondarySessionId, setSecondarySessionId] = createSignal<string>();
  const [splitRatio, setSplitRatio] = createSignal(50);
  const [draggingSplit, setDraggingSplit] = createSignal(false);
  const [focusedPane, setFocusedPane] = createSignal<'primary' | 'secondary'>('primary');
  let scroll!: HTMLDivElement;
  let outerScroll: HTMLDivElement | undefined;
  let innerScroll: HTMLDivElement | undefined;
  let outerStage: HTMLDivElement | undefined;
  let innerStage: HTMLDivElement | undefined;
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  let virtualHandle: BotTranscriptVirtualHandle | undefined;
  const scrollController = createChatScrollController({ onPinnedChange: setPinnedAtBottom });
  scrollController.setVirtualOffsetResolver((msgId) => {
    const idx = virtualHandle?.resolveIndex(msgId) ?? -1;
    return idx >= 0 ? virtualHandle?.getItemStart(idx) : undefined;
  });
  const olderReclaim = createBotOlderPagesReclaim(
    () => scroll,
    () => {
      setOlder([]);
      setOlderCursor(undefined);
      queueMicrotask(() => virtualHandle?.reconcileAfterReclaim());
    },
    (computeNextTop) => scrollController.adjustScrollTopProgrammatically(computeNextTop),
  );
  onCleanup(() => {
    olderReclaim.dispose();
    scrollController.dispose();
  });
  let input: HTMLElement | undefined;
  let findInput: HTMLInputElement | undefined;
  let _mainHostEl: HTMLElement | undefined;
  let splitContainerEl: HTMLDivElement | undefined;

  const SPLIT_MIN_WIDTH = 1040;
  const canSplit = () => workspaceWidth() >= SPLIT_MIN_WIDTH;
  const splitActive = () =>
    Boolean(
      canSplit() &&
        secondarySessionId() &&
        secondarySessionId() !== selected() &&
        (sessions.data() ?? []).some((s) => s.id === secondarySessionId() && !s.archived),
    );

  createEffect(
    () => [props.bot.id, selected()] as const,
    ([botId, sid]) => {
      compactAction.clearError();
      optimisticSend.clearSendError();
      reportFocusedBotConversation(invoke, botId, sid);
    },
  );

  let stopHostWidthObserver: (() => void) | undefined;
  onCleanup(() => stopHostWidthObserver?.());
  function bindMainHost(el: HTMLElement) {
    _mainHostEl = el;
    stopHostWidthObserver?.();
    stopHostWidthObserver = observeHostWidth(el, setWorkspaceWidth);
  }

  // Consume any staged draft (Run Detail diagnosis or prefill-only tidehand://ask) when opening or viewing this BOT.
  const botDraftVersion = useBotDraftVersion();
  createEffect(
    () => [props.bot.id, remote.activeHost()?.hostId ?? 'local', props.sessionId, botDraftVersion()] as const,
    ([botId, hostScope]) => {
      const staged = consumeBotDraft(botId, hostScope);
      if (staged) {
        setDraft((prev) => (prev.trim() ? `${prev}\n\n${staged}` : staged));
        queueMicrotask(() => input?.focus());
      }
    },
  );

  // Clear ephemeral side-question state whenever right rail closes or active session changes.
  createEffect(
    () => props.panel.open,
    (open) => {
      if (!open && rightRailMode() === 'side_question') {
        setRightRailMode('inspector');
        setSideEntries([]);
        setSideQuote(undefined);
      }
    },
  );

  const liveAttentions = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const botLiveState = createMemo(() =>
    resolveBotLiveAvatarState({
      botId: props.bot.id,
      archived: props.bot.archived,
      runs: runs.data(),
      attentions: liveAttentions.data(),
    }),
  );

  const cursor = () => (olderCursor() === undefined ? messages.data()?.nextBeforeSeq : (olderCursor() ?? undefined));
  const persistedTranscript = createMemo(() => {
    const all = [...older(), ...(messages.data()?.items ?? [])];
    return [...new Map(all.map((message) => [message.id, message])).values()].sort((a, b) => a.seq - b.seq);
  });
  const optimisticSend = createBotOptimisticSend({
    botId: () => props.bot.id,
    sessionId: selected,
    isArchived: () => Boolean(props.bot.archived || session()?.archived),
    isBurningAnnotations: burningAnnotations,
    isRemote: () => remote.isRemote(),
    language,
    persistedTranscript,
    authoritativeRuns: () => runs.data(),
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
    resolveAttachmentsWithBurnIn,
    onAnnotationBurnFailed: () => {
      setStarterSending(false);
      showNotice(t('desktop.bots.failedToRenderImageAnnotations'), undefined, 'error');
    },
    onBeforeSendClear: () => {
      setStarterSending(false);
      toast.dismiss('quick-new-return');
    },
    pinToBottom: () => scrollController.pinToBottom(),
    onSessionResolved: (botIdAtSend, resolvedSessionId) => {
      if (resolvedSessionId !== selected() || !props.sessionId) {
        go(`bots/${botIdAtSend}/${resolvedSessionId}`);
      }
    },
  });
  const transcript = optimisticSend.transcript;

  const navTurns = createMemo(() => deriveBotTranscriptNavTurns(transcript()));
  const navGuide = createConversationNavGuide({
    sessionKey: () => (selected() ? `${props.bot.id}:${selected()}` : undefined),
    turns: navTurns,
    hasOlder: () => cursor() !== undefined,
    onLoadOlder: () => showOlder(),
    scrollController,
    findBarOpen: findOpen,
    adapter: createVirtualConversationNavAdapter({
      resolveIndex: (msgId, fallback) => virtualHandle?.resolveIndex(msgId) ?? fallback,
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

  const { remoteLiveByRun } = createRemoteBotRunOverlay({
    botId: () => props.bot.id,
    runs: () => runs.data() ?? [],
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
  });

  const mergedBotRuns = createMemo(() => {
    const liveOverlay = remoteLiveByRun();
    const mergedSource = optimisticSend.mergeRuns(runs.data() ?? []);
    return mergedSource.map((item) => mergeRemoteRunOverlay(item, liveOverlay[item.id]));
  });

  const sessionRuns = createMemo(() => {
    const id = selected();
    if (!id) return [] as Run[];
    return mergedBotRuns()
      .filter(
        (item) =>
          !isInternalProactiveReflectionRun(item) &&
          item.request.executor.kind === 'bot' &&
          item.request.executor.id === props.bot.id &&
          item.request.target.sessionId === id,
      )
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const changeSetsByRunId = createMemo(() => new Map((turnChanges.data() ?? []).map((cs) => [cs.runId, cs])));
  const controlActionsByRunId = createMemo(() => groupControlActionsByRunId(controlActions.data()));
  const activeRun = createMemo(() => selectActiveSessionRun(sessionRuns(), activeRunStatuses));
  const displayActiveRun = createMemo(() => {
    const scope = { botId: props.bot.id, sessionId: selected() };
    return resolveSessionDisplayActiveRun(activeRun(), sessionRuns(), liveAttentions.data(), scope);
  });
  const hasPendingAskUser = createMemo(() =>
    hasScopedPendingAskUser(liveAttentions.data(), sessionRuns(), { botId: props.bot.id, sessionId: selected() }),
  );
  const queuedRuns = createMemo<Run[]>((prev) => selectQueuedSessionRuns(sessionRuns(), activeRun()?.id, prev));
  const composerSurfaceBlocks = createMemo(() => collectA2uiBlocksFromMessages(transcript()));
  const latestRun = () => sessionRuns()[0];
  const inProgress = () => !!activeRun();
  const interim = () => {
    const current = activeRun();
    return current && !transcript().some((item) => item.runId === current.id && item.role === 'assistant')
      ? current.text
      : '';
  };
  const lastUserMessageId = createMemo(() => {
    const items = transcript();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.role === 'user') return items[i]!.id;
    }
    return undefined;
  });
  const lastAssistantMessageId = createMemo(() => {
    const items = transcript();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.role === 'assistant') return items[i]!.id;
    }
    return undefined;
  });
  const userHistory = createMemo(() => extractBotUserHistory(transcript(), language()));
  const findMatches = createMemo(() => findBotTranscriptMatches(transcript(), findQuery(), language()));
  const findMatchSet = createMemo(() => new Set(findMatches()));
  const activeMatchId = () => findMatches()[findIndex()];

  const [terminalOpen, setTerminalOpen] = createSignal(false);
  const onGlobalKeyDown = (event: KeyboardEvent) => {
    if (document.body.dataset.shortcutRecording === 'true') return;
    if (matchesAppShortcut(event, 'newConversation') && !document.querySelector('dialog[open]') && canCreateSession()) {
      event.preventDefault();
      quickNew.startQuickNew();
      return;
    }
    if (matchesAppShortcut(event, 'toggleTerminal') && !document.querySelector('dialog[open]') && !remote.isRemote()) {
      event.preventDefault();
      setTerminalOpen((v) => !v);
      return;
    }
    if (matchesAppShortcut(event, 'findInChat')) {
      event.preventDefault();
      setFindOpen(true);
      queueMicrotask(() => {
        findInput?.focus();
        findInput?.select();
      });
    } else if (findOpen() && event.key === 'Escape') {
      event.preventDefault();
      setFindOpen(false);
      setFindQuery('');
    }
  };
  document.addEventListener('keydown', onGlobalKeyDown);
  onCleanup(() => document.removeEventListener('keydown', onGlobalKeyDown));

  // Honor session jump requests initiated by Cmd+K global FTS5 search results.
  createEffect(
    () => sessions.data(),
    (list) => {
      const jumpId = consumeJumpSessionIf(list);
      if (jumpId && selected() !== jumpId) go(`bots/${props.bot.id}/${jumpId}`);
    },
  );

  // Honor Library composer draft handoff (pre-attaches staged file without auto-sending).
  createEffect(
    () => ({ botId: props.bot.id, sessionId: selected() }),
    ({ botId, sessionId }) => {
      const handoff = consumeComposerHandoff(botId, sessionId);
      if (!handoff) return;
      setStagedAttachments((current) =>
        current.some((item) => item.id === handoff.attachment.id) ? current : [...current, handoff.attachment],
      );
      if (handoff.note && !draft().trim()) {
        setDraft(handoff.note);
      }
      queueMicrotask(() => input?.focus());
    },
  );

  // Open inspector automatically when jumping to a BOT's isolated workspace document from Library.
  createKeyedEffect(
    () => props.bot.id,
    (botId) => {
      try {
        if (sessionStorage.getItem(OPEN_INSPECTOR_FILES_STORAGE_KEY) === botId && !props.panel.open) {
          props.panel.toggle();
        }
      } catch {
        // Ignore storage restrictions.
      }
    },
    { skipInitial: false },
  );

  const modelSetupBannerMode = createMemo(() =>
    resolveBotModelSetupBannerMode({
      directory: models.data(),
      isRemote: remote.isRemote(),
      canManage: remote.canManage(),
      hostOnline: remote.activeHost()?.connectionState.kind === 'online',
      offlineFallback: models.offlineFallback(),
    }),
  );

  const isStepCommittedConnection = createMemo(() =>
    isStepCommittedSelection(models.data(), session()?.modelOverride, props.bot.selection),
  );

  createEffect(
    () => ({ q: findQuery(), total: findMatches().length }),
    () => {
      setFindIndex(0);
    },
  );

  createEffect(
    () => activeMatchId(),
    (targetId) => {
      if (targetId && scroll) virtualHandle?.jumpToMessage(targetId, { behavior: 'smooth' });
    },
  );

  function showNotice(text: string, action?: { label: string; onClick: () => void }, tone: ToastTone = 'neutral') {
    toast.show(text, {
      tone,
      ...(action ? { action: { label: action.label, onClick: action.onClick, accent: true } } : {}),
    });
  }

  function openSideQuestion(options?: { quote?: string; question?: string }) {
    if (options?.quote) setSideQuote(options.quote);
    if (options?.question) setSidePendingQuestion(options.question);
    setRightRailMode('side_question');
    if (!props.panel.open) props.panel.toggle();
  }

  function openSplitSession(targetId: string) {
    if (!canSplit() || !targetId || targetId === selected()) return;
    setSecondarySessionId(targetId);
    setFocusedPane('secondary');
    if (props.panel.open) props.panel.toggle();
  }

  function swapSplitPanes() {
    const sec = secondarySessionId();
    const pri = selected();
    if (!sec || !pri || sec === pri) return;
    setSecondarySessionId(pri);
    go(`bots/${props.bot.id}/${sec}`);
  }

  function startSplitResize(event: PointerEvent) {
    beginSplitPaneResize({
      container: splitContainerEl,
      event,
      onDragging: setDraggingSplit,
      onRatio: setSplitRatio,
    });
  }

  createEffect(
    () => ({ host: remote.activeHost()?.hostId ?? 'local', botId: props.bot.id, sid: selected() }),
    ({ sid }) => {
      if (quickNew.syncActiveSession(sid)) {
        setSideEntries([]);
        setSideQuote(undefined);
        setOlder([]);
        setOlderCursor(undefined);
      }
    },
  );

  createEffect(
    () => splitActive(),
    (isSplit) => {
      const target = isSplit ? innerScroll : outerScroll;
      const targetStage = isSplit ? innerStage : outerStage;
      if (target) {
        scroll = target;
        scrollController.attach(target);
        navGuide.bindScroller(target);
        virtualHandle?.notifyScrollElementChanged();
      }
      if (targetStage) {
        navGuide.bindStage(targetStage);
      }
    },
  );

  // Initialize share controller before the scroll-sync effect below reads `share.selectMode()`.
  const share = createBotConversationShare({
    bot: () => props.bot,
    session,
    sessionId: selected,
    transcript,
    onNotice: showNotice,
  });

  createEffect(
    () => {
      const sid = selected();
      const items = transcript();
      const last = items.at(-1);
      const interimLen = interim().length;
      const run = activeRun();
      const streamingMarker = run
        ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}:${run.stepNotes?.length ?? 0}`
        : '';
      olderReclaim.sync({
        olderCount: older().length,
        totalMessageCount: items.length,
        isPinnedAtBottom: pinnedAtBottom(),
        isVirtualized: virtualHandle?.isVirtualized() ?? false,
        hasActiveRun: Boolean(run),
        loadingOlder: loadOlder.pending(),
        hasJumpOrSearchHighlight: Boolean(findOpen() || activeMatchId()),
        hasReplyQuote: Boolean(replyTo()),
        shareSelectMode: share.selectMode(),
        hasActiveTextSelection: hasNonCollapsedWindowSelection(),
      });
      const latest = latestRun();
      const tailChrome = `${!run && latest?.error && !latest.errorDismissed ? latest.id : ''}:${hasPendingAskUser() ? '1' : ''}`;
      return {
        sessionKey: sid ? `${props.bot.id}:${sid}` : undefined,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
        streaming: Boolean(run || interimLen > 0),
        tailKey: last
          ? `${last.id}:${last.seq}:${interimLen}:${streamingMarker}:${tailChrome}`
          : `interim:${interimLen}:${streamingMarker}:${tailChrome}`,
      };
    },
    (snapshot) => {
      scrollController.update(snapshot);
    },
  );

  // Honor Library or Read Aloud message jump only once the target session has loaded
  // (placed after scrollController.update so cross-session cached jumps unpin after sessionKey resets).
  createEffect(
    () => ({ sessionId: selected() ?? '', loading: messages.loading(), items: transcript() }),
    ({ loading, items }) => {
      if (loading || items.length === 0 || !scroll) return;
      const targetMsgId = consumeJumpMessageIf((id) => items.some((m) => m.id === id));
      if (targetMsgId) virtualHandle?.jumpToMessage(targetMsgId, { highlight: true });
    },
  );

  const { selectSession, removeStagedAttachment, saveDraftAnnotations } = quickNew;

  async function resolveAttachmentsWithBurnIn(attachmentIds: string[]): Promise<string[]> {
    setBurningAnnotations(true);
    try {
      return await resolveBurnedAttachments({
        botId: props.bot.id,
        attachmentIds,
        annotationsByAttachmentId: stagedAnnotations(),
        invoke,
      });
    } finally {
      setBurningAnnotations(false);
    }
  }

  const windowFocused = useDocumentVisibleFocused();
  useForegroundAutoMarkRead({
    kind: 'bot',
    entityId: () => props.bot.id,
    sessionId: selected,
    unread: () => resolveSessionUnreadFlag(session(), session()?.lastAssistantMessageAt),
    latestReplyAt: () => session()?.lastAssistantMessageAt,
    windowFocused,
  });

  function togglePlanMode() {
    const sid = selected();
    if (!sid || props.bot.archived || session()?.archived) return;
    const nextEnabled = !session()?.planMode;
    void action.execute(
      () => invoke('conversations.setPlanMode', { botId: props.bot.id, sessionId: sid, enabled: nextEnabled }),
      () => showNotice(nextEnabled ? t('common.session.planModeOn') : t('common.session.planModeOff')),
      { refreshScopes: BOT_REFRESH_SCOPES.planMode },
    );
  }

  const send = optimisticSend.send;

  const steerOutbox = new Map<string, string>();
  async function steer(
    messageText: string,
    attachmentIds: string[],
    options?: { voiceDictation?: true },
  ): Promise<boolean> {
    const sid = selected();
    if (!sid || !messageText.trim() || props.bot.archived || session()?.archived || burningAnnotations()) return false;
    const steerKey = `${props.bot.id}:${sid}:${messageText}:${attachmentIds.join(',')}`;
    let succeeded = false;
    await action.execute(
      async () => {
        let finalIds = attachmentIds;
        try {
          finalIds = await resolveAttachmentsWithBurnIn(attachmentIds);
        } catch {
          showNotice(t('desktop.bots.failedToRenderImageAnnotations2'), undefined, 'error');
          throw new Error('ANNOTATION_BURN_FAILED');
        }
        const reqId = steerOutbox.get(steerKey) ?? requestId();
        if (!steerOutbox.has(steerKey)) {
          if (steerOutbox.size >= 32) steerOutbox.delete(steerOutbox.keys().next().value!);
          steerOutbox.set(steerKey, reqId);
        }
        return invoke<SteerDeliveryResult>('runs.steerActive', {
          botId: props.bot.id,
          sessionId: sid,
          requestId: reqId,
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
          ...(options?.voiceDictation === true ? { voiceDictation: true } : {}),
        }).catch((err) => {
          if (!isUncertainSteerError(err)) steerOutbox.delete(steerKey);
          throw err;
        });
      },
      (result) => {
        steerOutbox.delete(steerKey);
        succeeded = true;
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
        if (result.delivery === 'steered') showNotice(t('desktop.bots.steeredActiveTurn2'), undefined, 'success');
        else if (result.delivery === 'queued' && result.reason === 'STEER_UNSUPPORTED')
          showNotice(t('desktop.bots.engineDoesNotSupportMid'), undefined, 'warning');
        else if (result.delivery === 'queued') showNotice(t('desktop.bots.queuedFirstForNextTurn'));
      },
      { refreshScopes: false },
    );
    return succeeded;
  }

  function sendStarterPrompt(promptText: string) {
    if (starterSending() || action.pending() || inProgress() || props.bot.archived || session()?.archived) return;
    setStarterSending(true);
    void send(promptText, []);
  }

  const [dismissedFailedRunId, setDismissedFailedRunId] = createSignal<string | null>(null);

  function retryRun(runId: string) {
    if (inProgress() || props.bot.archived || session()?.archived) return;
    setDismissedFailedRunId(null);
    void action.execute(
      () => invoke('conversations.retry', { botId: props.bot.id, runId, requestId: requestId() }),
      undefined,
      { refreshScopes: BOT_REFRESH_SCOPES.send },
    );
  }

  function editAndResend(message: ConversationMessage, nextText: string) {
    const sid = selected();
    if (!sid || inProgress() || props.bot.archived || session()?.archived) return;
    void action.execute(
      () =>
        invoke('conversations.editAndResend', {
          botId: props.bot.id,
          sessionId: sid,
          messageId: message.id,
          text: nextText,
          requestId: requestId(),
        }),
      () => {
        if (useSpeechTtsState()().sessionId === sid) stopSpeechTts();
      },
      { refreshScopes: BOT_REFRESH_SCOPES.editMessage },
    );
  }

  function deleteMessage(message: ConversationMessage) {
    const sid = selected();
    if (!sid || inProgress() || props.bot.archived || session()?.archived) return;
    void action.execute(
      () =>
        invoke('conversations.deleteMessage', {
          botId: props.bot.id,
          sessionId: sid,
          messageId: message.id,
          confirmedHighRisk: true,
        }),
      () => {
        if (useSpeechTtsState()().messageId === message.id) stopSpeechTts();
      },
      { refreshScopes: BOT_REFRESH_SCOPES.editMessage },
    );
  }

  function forkMessage(message: ConversationMessage) {
    const sid = selected();
    if (!sid || props.bot.archived) return;
    void action.execute(
      () =>
        invoke<Conversation>('conversations.fork', { botId: props.bot.id, sessionId: sid, fromMessageId: message.id }),
      (forked) => {
        selectSession(forked.id);
        showNotice(
          t('desktop.bots.forkedInto', { title: forked.title }),
          canSplit() ? { label: t('desktop.bots.compareSideBySide'), onClick: () => openSplitSession(sid) } : undefined,
          'success',
        );
      },
      { refreshScopes: BOT_REFRESH_SCOPES.fork },
    );
  }

  function compactSession(focus?: string, targetSessionId?: string) {
    const sid = targetSessionId ?? selected();
    if (!sid || compactAction.pending() || props.bot.archived) return;
    if (sid === selected() && (inProgress() || session()?.archived)) return;
    setCompactingSessionId(sid);
    void compactAction
      .execute(
        () =>
          invoke<{ beforeTokens?: number; afterTokens?: number }>('conversations.compact', {
            botId: props.bot.id,
            sessionId: sid,
            ...(focus ? { instructions: focus } : {}),
          }),
        (result) =>
          showNotice(
            formatBotCompactNotice(
              result,
              formatCompactTokens,
              (before, after) => t('desktop.bots.contextCompactedDelta', { before, after }),
              t('desktop.bots.contextCompacted'),
            ),
            undefined,
            'success',
          ),
        { refreshScopes: BOT_REFRESH_SCOPES.compact },
      )
      .finally(() => {
        if (compactingSessionId() === sid) setCompactingSessionId(undefined);
      });
  }

  function exportSession(targetSessionId?: string) {
    const sid = targetSessionId ?? selected();
    if (!sid) return;
    void action.execute(
      async () => {
        const outcome = await exportBotSessionMarkdown({
          botId: props.bot.id,
          sessionId: sid,
          invoke,
          writeClipboard: (text) => navigator.clipboard?.writeText(text) ?? Promise.resolve(),
        });
        if (outcome.destination === 'file') {
          showNotice(t('desktop.bots.exported', { fileName: outcome.fileName }), undefined, 'success');
        } else {
          showNotice(t('desktop.bots.copiedMarkdownTranscriptToClipboard'), undefined, 'success');
        }
      },
      undefined,
      { refreshScopes: false },
    );
  }

  async function handleA2uiAction(
    messageId: string,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const result = await dispatchBotA2uiAction({
      botId: props.bot.id,
      sessionId: selected(),
      messageId,
      act,
      summary,
      blockId,
      cardAction,
      displayText,
      requestId: requestId(),
      invoke,
    });
    scrollController.pinToBottom();
    if (result.sessionId !== selected() || !props.sessionId) {
      go(`bots/${props.bot.id}/${result.sessionId}`);
    }
    refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
  }

  function showOlder() {
    const sessionId = selected();
    if (!sessionId || cursor() === undefined) return;
    const previousHeight = scroll.scrollHeight;
    void loadOlder.execute(
      () =>
        invoke<ConversationPage>('conversations.page', {
          botId: props.bot.id,
          sessionId,
          beforeSeq: cursor(),
          limit: 50,
        }),
      (result) => {
        if (sessionId !== selected()) return;
        setOlder((current) => [...result.items, ...current]);
        setOlderCursor(result.nextBeforeSeq ?? null);
        requestAnimationFrame(() => {
          scrollController.adjustScrollTopProgrammatically(
            (target) => target.scrollTop + (target.scrollHeight - previousHeight),
          );
        });
      },
      { refreshScopes: false },
    );
  }

  let composerHandle: { insertMention: (ref: { kind: 'file' | 'dir'; id: string; label: string }) => void } | undefined;
  const insertFileMention = (ref: { kind: 'file' | 'dir'; relPath: string; name: string }) =>
    composerHandle?.insertMention({ kind: ref.kind, id: ref.relPath, label: ref.name });

  async function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDraggingOver(false);
    if (props.bot.archived || session()?.archived) return;
    const mentionRef = readWorkspaceMentionFromDrop(event.dataTransfer);
    if (mentionRef) return insertFileMention(mentionRef);
    await stageDroppedBotFiles({
      botId: props.bot.id,
      files: [...(event.dataTransfer?.files ?? [])],
      fileToBase64,
      onStage: (meta) => setStagedAttachments((list) => [...list, meta]),
    });
  }

  const renderPrimaryFooter = () => (
    <Show when={!share.selectMode()} fallback={<DesktopShareSelectionBar controller={share} />}>
      <InlineAttentionCard
        sessionRuns={sessionRuns()}
        bot={props.bot}
        lineageScope={{ botId: props.bot.id, sessionId: selected() }}
      />
      <BotDelegationsStrip
        tasks={activeDelegations.data() ?? []}
        open={delegationsOpen()}
        pending={action.pending()}
        onToggle={() => setDelegationsOpen((open) => !open)}
        onCancelTask={(taskId) =>
          void action.execute(
            () => invoke('botTasks.cancel', { taskId }),
            () => activeDelegations.refresh(),
            {
              refreshScopes: BOT_REFRESH_SCOPES.cancelTask,
            },
          )
        }
      />
      <BotComposer
        bot={props.bot}
        botsById={botsById()}
        session={session()}
        projectId={session()?.projectId}
        models={models.data()}
        activeRun={activeRun()}
        pendingAskUser={hasPendingAskUser()}
        queuedRuns={queuedRuns()}
        userHistory={userHistory()}
        draft={draft()}
        setDraft={setDraft}
        stagedAttachments={stagedAttachments()}
        setStagedAttachments={setStagedAttachments}
        stagedAnnotations={stagedAnnotations()}
        onAnnotateAttachment={(att) => setPreviewTarget({ attachment: att, annotate: true })}
        onRemoveAttachment={removeStagedAttachment}
        replyTo={replyTo()}
        surfaceBlocks={composerSurfaceBlocks()}
        onClearReply={() => setReplyTo(undefined)}
        onSend={send}
        onSteer={steer}
        onNotice={showNotice}
        onSideQuestion={(q) => openSideQuestion(q ? { question: q } : undefined)}
        onStop={() => {
          const current = activeRun();
          if (current && current.status !== 'cancelling') {
            void stopAction.execute(() => invoke('runs.cancel', { runId: current.id }), undefined, {
              refreshScopes: BOT_REFRESH_SCOPES.cancelRun,
            });
          }
        }}
        onNewConversation={() => quickNew.startQuickNew()}
        onSplitQueuedToNewSession={canCreateSession() ? quickNew.splitQueuedToNewSession : undefined}
        onCompact={(focus) => compactSession(focus)}
        onTogglePlanMode={togglePlanMode}
        compacting={compactAction.pending() && compactingSessionId() === selected()}
        planMode={Boolean(session()?.planMode)}
        onExport={() => exportSession()}
        onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
        inputRef={(el) => {
          input = el;
        }}
        composerHandleRef={(handle) => {
          composerHandle = handle;
        }}
        pending={action.pending() || burningAnnotations()}
        error={optimisticSend.sendError() ?? action.error() ?? compactAction.error()}
      />
      <BotTerminalHost
        botId={props.bot.id}
        workspacePath={props.bot.workspacePath}
        open={terminalOpen()}
        remoteActive={remote.isRemote()}
        onClose={() => setTerminalOpen(false)}
      />
    </Show>
  );

  const renderPrimaryTranscript = () => (
    <>
      <BotFindBar
        open={findOpen()}
        query={findQuery()}
        matchCount={findMatches().length}
        activeIndex={findIndex()}
        inputRef={(el) => {
          findInput = el;
        }}
        onQueryChange={setFindQuery}
        onPrev={() => setFindIndex((i) => (i - 1 + findMatches().length) % findMatches().length)}
        onNext={() => setFindIndex((i) => (i + 1) % findMatches().length)}
        onClose={() => {
          setFindOpen(false);
          setFindQuery('');
        }}
      />

      <BotTranscriptBody
        bot={props.bot}
        botsById={botsById()}
        session={session()}
        sessionId={selected()}
        splitActive={splitActive()}
        queryError={messages.error() ?? sessions.error() ?? runs.error()}
        loading={messages.loading() || sessions.loading()}
        hasOlder={cursor() !== undefined}
        loadOlderPending={loadOlder.pending()}
        loadOlderError={loadOlder.error()}
        onRetryQueries={() => {
          messages.refresh();
          sessions.refresh();
          runs.refresh();
        }}
        onLoadOlder={showOlder}
        transcript={transcript()}
        runsById={runsById()}
        changeSetsByRunId={changeSetsByRunId()}
        controlActionsByRunId={controlActionsByRunId()}
        lastUserMessageId={lastUserMessageId()}
        lastAssistantMessageId={lastAssistantMessageId()}
        inProgress={inProgress()}
        interim={interim()}
        activeRun={displayActiveRun()}
        latestRun={latestRun()}
        dismissedFailedRunId={dismissedFailedRunId()}
        botLiveState={botLiveState()}
        isStepCommittedConnection={isStepCommittedConnection()}
        starterSending={starterSending()}
        actionPending={action.pending()}
        findMatchSet={findMatchSet()}
        activeMatchId={activeMatchId()}
        onSendStarterPrompt={sendStarterPrompt}
        onOpenMemoryPanel={openMemoryPanel}
        onReply={(msg) => {
          setReplyTo(msg);
          queueMicrotask(() => input?.focus());
        }}
        onFork={forkMessage}
        onRewind={(msg) => setRewindTarget(msg)}
        onRetryRun={retryRun}
        onEditResend={editAndResend}
        onEditFailedUserDraft={(text) => {
          setDraft(text);
          input?.focus();
        }}
        onDelete={deleteMessage}
        onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
        onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
        onSideQuestion={(quote) => openSideQuestion(quote ? { quote } : undefined)}
        onA2uiAction={handleA2uiAction}
        onSendMessage={(text) => send(text, [])}
        onInsertDraft={(text) => {
          setDraft((prev) => (prev ? `${prev}\n${text}` : text));
          queueMicrotask(() => input?.focus());
        }}
        onDismissFailedRun={(runId) => setDismissedFailedRunId(runId)}
        onNotice={showNotice}
        modelSetupBannerMode={modelSetupBannerMode()}
        share={share}
        onStepsCollapse={() => scrollController.restoreFollowTailIfAtBottom()}
        getScrollElement={() => scroll}
        scrollController={scrollController}
        pinnedAtBottom={pinnedAtBottom()}
        navKeepMessageId={navKeepMessageId()}
        hasActiveDecision={hasPendingAskUser()}
        isSettledOptimisticMessage={optimisticSend.isSettledOptimisticMessage}
        onVirtualizerReady={(handle) => {
          virtualHandle = handle;
        }}
      />
    </>
  );

  return (
    <>
      <div
        class={['bot-drop-host', { 'is-dragging': draggingOver() }]}
        onDragOver={(e) => {
          if (isWorkspaceMentionDrag(e.dataTransfer)) {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          } else if (e.dataTransfer?.types.includes('Files')) {
            e.preventDefault();
            setDraggingOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDraggingOver(false);
        }}
        onDrop={(e) => void handleDrop(e)}
      >
        <WorkspaceLayout
          panel={props.panel}
          forceInspectorOverlay={splitActive()}
          splitBody={splitActive()}
          mainRef={bindMainHost}
          name={props.bot.name}
          inspectorLabel={
            rightRailMode() === 'side_question' ? t('desktop.bots.sideQuestion') : t('desktop.base.details')
          }
          inspectorTitle={props.bot.name}
          inspectorSubtitle={props.bot.summary || props.bot.role}
          onEditInspectorIdentity={
            rightRailMode() === 'inspector' && inspectorSubpage() === 'none' ? () => setEditing(true) : undefined
          }
          inspectorLeading={
            rightRailMode() === 'side_question' || inspectorSubpage() !== 'none' ? (
              <BotInspectorLeading
                rightRailMode={rightRailMode()}
                inspectorSubpage={inspectorSubpage()}
                onExitSideQuestion={() => {
                  setRightRailMode('inspector');
                  setSideEntries([]);
                  setSideQuote(undefined);
                }}
                onExitSubpage={() => setInspectorSubpage('none')}
              />
            ) : undefined
          }
          inspectorMark={
            <AvatarPickerPopover
              entity="bot"
              entityId={props.bot.id}
              name={props.bot.name}
              value={resolveBotAvatar(props.bot)}
              disabled={action.pending() || !canEditBotAvatarForHost(remote.activeHost(), props.bot)}
              onChange={(next: EntityAvatarConfig) => {
                void action.execute(
                  () =>
                    invoke('bots.save', {
                      id: props.bot.id,
                      expectedVersion: props.bot.version,
                      ...(remote.isRemote() ? {} : { name: props.bot.name, role: props.bot.role }),
                      avatar: next,
                    }),
                  undefined,
                  { refreshScopes: BOT_REFRESH_SCOPES.avatar },
                );
              }}
            >
              <Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />
            </AvatarPickerPopover>
          }
          mark={<Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />}
          headerCenter={
            <BotHeaderSessionCluster
              bot={props.bot}
              session={session()}
              sessions={sessions.data() ?? []}
              projects={props.projects}
              selected={selected()}
              draftSessionId={draft().trim() ? selected() : undefined}
              canCreate={canCreateSession()}
              canSplit={canSplit()}
              secondarySessionId={splitActive() ? secondarySessionId() : undefined}
              newConvTooltip={quickNew.formatNewConvTooltip()}
              mark={<Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />}
              onSelect={selectSession}
              onQuickNew={() => quickNew.startQuickNew()}
              onOpenSplit={openSplitSession}
              onStopSession={(sid) => {
                const targetRun = findStoppableSessionRun(runs.data() ?? [], props.bot.id, sid);
                if (targetRun) {
                  void action.execute(() => invoke('runs.cancel', { runId: targetRun.id }), undefined, {
                    refreshScopes: BOT_REFRESH_SCOPES.cancelRun,
                  });
                }
              }}
              onCompactSession={(sid) => compactSession(undefined, sid)}
              onExport={(sid) => exportSession(sid)}
              onPromoteToFlow={() => {
                setDraft(t('desktop.bots.pleaseDistillTheWorkflowWe'));
                queueMicrotask(() => input?.focus());
              }}
            />
          }
          actions={
            <BotWorkspaceHeaderActions
              botId={props.bot.id}
              remoteActive={remote.isRemote()}
              terminalOpen={terminalOpen() && !remote.isRemote()}
              sideQuestionActive={props.panel.open && rightRailMode() === 'side_question'}
              onToggleTerminal={() => setTerminalOpen((v) => !v)}
              onToggleSideQuestion={() =>
                props.panel.open && rightRailMode() === 'side_question' ? props.panel.toggle() : openSideQuestion()
              }
            />
          }
          inspectorActions={
            <BotInspectorActions
              bot={props.bot}
              sessionId={session()?.id}
              hasPendingDecision={
                botLiveState() === 'waiting' ||
                hasScopedPendingAttention(liveAttentions.data(), runs.data() ?? [], { botId: props.bot.id })
              }
              rightRailMode={rightRailMode()}
              inspectorSubpage={inspectorSubpage()}
              menuAnchor={inspectorMenuAnchor()}
              onMenuAnchorChange={setInspectorMenuAnchor}
            />
          }
          inspector={
            <BotInspectorRailContent
              open={props.panel.open}
              rightRailMode={rightRailMode()}
              bot={props.bot}
              session={session()}
              sessionId={selected()}
              liveState={botLiveState()}
              inspectorTab={inspectorTab()}
              onInspectorTabChange={setInspectorTab}
              inspectorSubpage={inspectorSubpage()}
              onSubpageChange={setInspectorSubpage}
              sideEntries={sideEntries()}
              setSideEntries={setSideEntries}
              sideQuote={sideQuote()}
              onClearQuote={() => setSideQuote(undefined)}
              sidePendingQuestion={sidePendingQuestion()}
              onConsumePendingQuestion={() => setSidePendingQuestion(undefined)}
              onQuoteToMain={(answerText) => {
                const snippet = answerText.trim().slice(0, 600);
                setDraft((prev) =>
                  prev ? `${prev}\n> ${snippet.replace(/\n/g, '\n> ')}\n` : `> ${snippet.replace(/\n/g, '\n> ')}\n`,
                );
                queueMicrotask(() => input?.focus());
              }}
              onBackToInspector={() => {
                setRightRailMode('inspector');
                setSideEntries([]);
                setSideQuote(undefined);
              }}
              onInsertFileMention={insertFileMention}
            />
          }
          scrollStageRef={(element) => {
            outerStage = element;
            if (!splitActive()) {
              navGuide.bindStage(element);
            }
          }}
          scrollRef={(element) => {
            outerScroll = element;
            if (!splitActive()) {
              scroll = element;
              scrollController.attach(element);
              navGuide.bindScroller(element);
              virtualHandle?.notifyScrollElementChanged();
            }
          }}
          scrollOverlay={
            <Show when={!splitActive()}>
              <ConversationNavOverlay guide={navGuide} />
            </Show>
          }
          footer={<Show when={!splitActive()}>{renderPrimaryFooter()}</Show>}
        >
          <Show when={splitActive()} fallback={renderPrimaryTranscript()}>
            <div ref={splitContainerEl} class="bot-split-container">
              <section
                class={['bot-split-pane bot-split-primary', { 'is-focused': focusedPane() === 'primary' }]}
                style={{ width: `${splitRatio()}%` }}
                aria-label={t('desktop.bots.primaryConversationPane')}
                onPointerDown={() => setFocusedPane('primary')}
                onFocusIn={() => setFocusedPane('primary')}
              >
                <div class="split-pane-head">
                  <div class="split-pane-title-wrap">
                    <Icon name="chat" />
                    <strong>{session()?.title ?? t('desktop.base.draftConversation')}</strong>
                  </div>
                </div>
                <div
                  class="entity-scroll-stage"
                  ref={(element) => {
                    innerStage = element;
                    if (splitActive()) {
                      navGuide.bindStage(element);
                    }
                  }}
                >
                  <div
                    class="entity-scroll split-pane-scroll"
                    ref={(element) => {
                      innerScroll = element;
                      if (splitActive()) {
                        scroll = element;
                        scrollController.attach(element);
                        navGuide.bindScroller(element);
                        virtualHandle?.notifyScrollElementChanged();
                      }
                    }}
                  >
                    {renderPrimaryTranscript()}
                  </div>
                  <ConversationNavOverlay guide={navGuide} />
                </div>
                {renderPrimaryFooter()}
              </section>
              <button
                type="button"
                class={['bot-split-divider', { 'is-dragging': draggingSplit() }]}
                aria-label={t('desktop.bots.resizeSplitPanes')}
                onPointerDown={startSplitResize}
              />
              <SolidLoading>
                <SecondarySessionPane
                  bot={props.bot}
                  botsById={botsById()}
                  sessionId={secondarySessionId()!}
                  primarySessionId={selected()}
                  sessions={sessions.data() ?? []}
                  runs={mergedBotRuns()}
                  models={models.data()}
                  focused={focusedPane() === 'secondary'}
                  onFocus={() => setFocusedPane('secondary')}
                  onSelectSession={(nextId) => {
                    if (nextId === selected()) return;
                    setSecondarySessionId(nextId);
                  }}
                  onSwapWithPrimary={swapSplitPanes}
                  onClose={() => {
                    setSecondarySessionId(undefined);
                    setFocusedPane('primary');
                  }}
                  onPreviewAttachment={(att, annotate) => setPreviewTarget({ attachment: att, annotate })}
                  onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
                  onSideQuestion={(quote) => openSideQuestion(quote ? { quote } : undefined)}
                  onNotice={showNotice}
                />
              </SolidLoading>
            </div>
          </Show>
        </WorkspaceLayout>

        <Show when={draggingOver()}>
          <div class="drop-overlay" aria-hidden="true">
            <div class="drop-overlay-card">
              <Icon name="attachment" />
              <strong>{t('desktop.bots.dropFilesToAttach')}</strong>
            </div>
          </div>
        </Show>
      </div>

      <BotPageModals
        bot={props.bot}
        sessionId={selected()}
        resolvedSessionId={session()?.id}
        allBots={activeBots()}
        botGroups={resolvedBotGroups()}
        stagedAttachments={stagedAttachments()}
        stagedAnnotations={stagedAnnotations()}
        previewTarget={previewTarget()}
        onClosePreview={() => setPreviewTarget(undefined)}
        onSaveDraftAnnotations={(attId, items) => {
          saveDraftAnnotations(attId, items);
          if (items.length) showNotice(t('desktop.bots.savedAnnotationMarks', { count: items.length }));
        }}
        onQuoteAnnotatedAttachment={(annotatedMeta) => {
          setStagedAttachments((list) => [...list, annotatedMeta]);
          showNotice(t('desktop.bots.annotatedCopyAttachedToComposer'));
          queueMicrotask(() => input?.focus());
        }}
        inspectDiff={inspectDiff()}
        onCloseInspectDiff={() => setInspectDiff(undefined)}
        rewindTarget={rewindTarget()}
        onCloseRewind={() => setRewindTarget(undefined)}
        onRewindCompleted={(result) => {
          if (useSpeechTtsState()().sessionId === selected()) stopSpeechTts();
          setRewindTarget(undefined);
          setDraft(result.targetMessageText);
          queueMicrotask(() => input?.focus());
          showNotice(
            result.revertedFileCount > 0
              ? t('desktop.bots.rewoundMessageSAndReverted', {
                  removedMessageCount: result.removedMessageCount,
                  revertedFileCount: result.revertedFileCount,
                })
              : t('desktop.bots.rewoundMessageS', { removedMessageCount: result.removedMessageCount }),
          );
        }}
        inviteOpen={inviteOpen()}
        onCloseInvite={() => setInviteOpen(false)}
        editing={editing()}
        onCloseEditing={() => setEditing(false)}
        archiveConfirm={archiveConfirm()}
        archiveError={archiveError()}
        onArchiveError={setArchiveError}
        onCloseArchiveConfirm={() => setArchiveConfirm(false)}
        deleteConfirm={deleteConfirm()}
        onCloseDeleteConfirm={() => setDeleteConfirm(false)}
        share={share}
      />
    </>
  );
}
