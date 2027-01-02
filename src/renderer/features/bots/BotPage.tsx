import { resolveBotAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { isFailedDisplayRun, type Run } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { SavedTaskActions } from '../onboarding/SavedTaskActions';
import { useRemoteContext } from '../../app/remote-context';
import { canCreateBotSessionForHost, canEditBotAvatarForHost } from '../../app/remote-privilege-gates';
import { createBotQuickNewSessionController, stageDroppedBotFiles } from './page/useBotQuickNewSession';
import {
  resolveSessionLatestReadActivityAt,
  resolveSessionUnreadFlag,
  useForegroundAutoMarkRead,
} from '../../app/unread-suppression';
import { WorkspaceLayout } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { createPresence } from '../../ui/motion/createPresence';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast, type ToastTone } from '../../ui/toast';
import type { ModelDirectory } from '../settings/model-types';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createDesktopSessionUnreadAnchor } from '../../shared/execution/useDesktopUnreadAnchor';
import { createVirtualConversationNavAdapter } from '../../shared/execution/conversation-nav-adapter';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { DesktopShareSelectionBar } from '../../shared/execution/ConversationShareOverlay';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { Avatar } from './Avatar';
import { BotComposer } from './BotComposer';
import { useHistoryJump } from '../sessions/history-jump';
import { consumeJumpMessageIf } from '../library/library-helpers';
import type { BotInspectorSubpage, BotInspectorTab } from './BotInspector';
import { useDocumentVisibleFocused } from '../../shared/useDocumentFocus';
import type { BotGroup } from '../groups/live-types';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import type { AttentionItem } from '../operations/live-types';
import { deriveBotTranscriptNavTurns, hasScopedPendingAttention } from './page/session-attention-state';
import { fileToBase64 } from './file-helpers';
import { BotDelegationsStrip } from './page/BotDelegationsStrip';
import { useSessionTypingSignal } from './useTypingSignal';
import { BotFindBar } from './page/BotFindBar';
import { BotInspectorActions, BotInspectorLeading, BotInspectorRailContent } from './page/BotInspectorChrome';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from './files/file-format';
import { useBotInspectorDeepLinkEffect } from './page/bot-inspector-links';
import { BotPageModals } from './page/BotPageModals';
import { BotSplitWorkspace } from './page/BotSplitWorkspace';
import { BotTranscriptBody, type BotTranscriptVirtualHandle } from './page/BotTranscriptBody';
import { ChatLocalFilePreviewHost, createChatLocalFilePreview } from './files/ChatLocalFilePreviewHost';
import { BotTerminalHost } from './page/BotTerminalHost';
import { resolveContextAwareSessionRoute } from '../sessions/sessions-routing';
import { BotWorkspaceHeaderActions } from './page/BotWorkspaceHeaderActions';
import { createBotConversationShare, findStoppableSessionRun } from './page/createBotConversationShare';
import { BOT_REFRESH_SCOPES, reportFocusedBotConversation, type BotPageProps } from './page/bot-page-actions';
import { createBotOlderPagesReclaim, hasNonCollapsedWindowSelection } from './page/older-pages-reclaim';
import { createBotOptimisticSend } from './page/createBotOptimisticSend';
import { createBotConversationQueries } from './page/remote-bot-open';
import { SessionPopover } from './SessionPopover';
import { JumpToBottomPill } from './page/JumpToBottomPill';
import { useBotConversationCommands } from './page/useBotConversationCommands';
import { useBotPageShortcutsAndDeepLinks } from './page/useBotPageShortcutsAndDeepLinks';
import { useBotSessionDerivedState } from './page/useBotSessionDerivedState';
import { useBotSplitPane } from './page/useBotSplitPane';
import type { SideQuestionEntry } from './SideQuestionView';
import { stopSpeechTts, useSpeechTtsState } from './useSpeechTts';
import type { AsyncBotTaskItem, AttachmentMeta, Bot, ConversationMessage, TurnChangeSetSummary } from './live-types';
import '../../shared/execution/execution.css';
import './bots.css';

export function BotPage(props: BotPageProps) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const { sessions, selected, session, messages, turnChanges, controlActions } = createBotConversationQueries(
    remote,
    () => props.bot.id,
    () => props.sessionId,
  );
  const split = useBotSplitPane({
    botId: () => props.bot.id,
    selectedSessionId: selected,
    sessions: () => sessions.data() ?? [],
    isPanelOpen: () => props.panel.open,
    togglePanel: () => props.panel.toggle(),
  });
  const runs = createHostQuery<Run[]>(
    'runs.list',
    () => ({
      botId: props.bot.id,
      ...(selected() && !split.splitActive() ? { activeSessionId: selected() } : {}),
      limit: 30,
      projection: 'chat',
    }),
    true,
    {
      // Ephemeral local/remote run stream overlays deliver incremental text/reasoning deltas directly;
      // exclude `runs:delta` so active streaming never triggers full `runs.list` IPC refetches.
      scopes: ['runs', 'runs:step', 'run_events', 'run_attempts', 'inbox_triage'],
    },
  );
  const activeDelegations = createHostQuery<AsyncBotTaskItem[]>(
    'botTasks.list',
    () => (selected() ? { botId: props.bot.id, sessionId: selected(), includeTerminal: false } : undefined),
    true,
  );
  const models = createHostQuery<ModelDirectory>('models.list');
  const liveAttentions = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const action = createHostAction();
  const stopAction = createHostAction();
  const [delegationsOpen, setDelegationsOpen] = createSignal(false);

  const [draft, setDraft] = createSignal('');
  const [stagedAttachments, setStagedAttachments] = createSignal<AttachmentMeta[]>([]);
  const [stagedAnnotations, setStagedAnnotations] = createSignal<Record<string, ImageAnnotationItem[]>>({});
  const [replyTo, setReplyTo] = createSignal<ConversationMessage>();
  const [previewTarget, setPreviewTarget] = createSignal<{ attachment: AttachmentMeta; annotate?: boolean }>();
  const [inspectDiff, setInspectDiff] = createSignal<{ changeSet: TurnChangeSetSummary; initialFile?: string }>();
  const [rewindTarget, setRewindTarget] = createSignal<ConversationMessage>();
  const [draggingOver, setDraggingOver] = createSignal(false);
  const dropOverlayPresence = createPresence(draggingOver, { exitMs: 140 });
  const [inspectorMenuAnchor, setInspectorMenuAnchor] = createSignal<{ x: number; y: number }>();
  const [editing, setEditing] = createSignal(false);
  const [inviteOpen, setInviteOpen] = createSignal(false);
  const [rightRailMode, setRightRailMode] = createSignal<'inspector' | 'side_question'>('inspector');
  const [inspectorTab, setInspectorTab] = createSignal<BotInspectorTab>('overview');
  const [inspectorSubpage, setInspectorSubpage] = createSignal<BotInspectorSubpage>('none');
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [archiveError, setArchiveError] = createSignal<unknown>();
  const [deleteConfirm, setDeleteConfirm] = createSignal(false);
  const [sideEntries, setSideEntries] = createSignal<SideQuestionEntry[]>([]);
  const [sideQuote, setSideQuote] = createSignal<string>();
  const [sidePendingQuestion, setSidePendingQuestion] = createSignal<string>();
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);

  let scroll!: HTMLDivElement;
  let outerScroll: HTMLDivElement | undefined;
  let innerScroll: HTMLDivElement | undefined;
  let outerStage: HTMLDivElement | undefined;
  let innerStage: HTMLDivElement | undefined;
  let virtualHandle: BotTranscriptVirtualHandle | undefined;
  let input: HTMLElement | undefined;
  let composerHandle: { insertMention: (ref: { kind: 'file' | 'dir'; id: string; label: string }) => void } | undefined;

  function showNotice(text: string, action?: { label: string; onClick: () => void }, tone: ToastTone = 'neutral') {
    toast.show(text, {
      tone,
      ...(action ? { action: { label: action.label, onClick: action.onClick, accent: true } } : {}),
    });
  }

  const openMemoryPanel = () => {
    setRightRailMode('inspector');
    setInspectorSubpage('none');
    setInspectorTab('memory');
    if (!props.panel.open) props.panel.toggle();
  };

  const openFilesPanel = () => {
    setRightRailMode('inspector');
    setInspectorSubpage('none');
    setInspectorTab('files');
    if (!props.panel.open) props.panel.toggle();
  };

  const localFilePreview = createChatLocalFilePreview({
    botId: () => props.bot.id,
    sessionId: () => selected(),
    archived: () => Boolean(props.bot.archived),
    onLocateInSidebar: () => openFilesPanel(),
  });

  function openSideQuestion(options?: { quote?: string; question?: string }) {
    if (options?.quote) setSideQuote(options.quote);
    if (options?.question) setSidePendingQuestion(options.question);
    setRightRailMode('side_question');
    if (!props.panel.open) props.panel.toggle();
  }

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

  const canCreateSession = createMemo(() => canCreateBotSessionForHost(remote.activeHost(), props.bot));

  const scrollController = createChatScrollController({
    onPinnedChange: setPinnedAtBottom,
    anchorToMessage: (messageId) => virtualHandle?.alignMessageToTop(messageId) ?? false,
  });
  scrollController.setVirtualOffsetResolver((msgId) => {
    const idx = virtualHandle?.resolveIndex(msgId) ?? -1;
    return idx >= 0 ? virtualHandle?.getItemStart(idx) : undefined;
  });

  const commands = useBotConversationCommands({
    bot: () => props.bot,
    routeSessionId: () => props.sessionId,
    selectedSessionId: selected,
    session,
    inProgress: () => derived.inProgress(),
    canSplit: split.canSplit,
    messagesNextBeforeSeq: () => messages.data()?.nextBeforeSeq,
    action,
    stagedAnnotations,
    setDraft,
    setStagedAttachments,
    setStagedAnnotations,
    setReplyTo,
    selectSession: (sid) => quickNew.selectSession(sid),
    openSplitSession: split.openSplitSession,
    send: (text, attachmentIds) => optimisticSend.send(text, attachmentIds),
    getScrollEl: () => scroll,
    scrollController,
    onClearUnreadAnchor: () => unreadAnchor.clearForActiveSession(),
    showNotice,
    t,
  });

  const olderReclaim = createBotOlderPagesReclaim(
    () => scroll,
    () => {
      commands.setOlder([]);
      commands.setOlderCursor(undefined);
      queueMicrotask(() => virtualHandle?.reconcileAfterReclaim());
    },
    (computeNextTop) => scrollController.adjustScrollTopProgrammatically(computeNextTop),
  );
  onCleanup(() => {
    olderReclaim.dispose();
    scrollController.dispose();
  });

  const persistedTranscript = createMemo(() => {
    const all = [...commands.older(), ...(messages.data()?.items ?? [])];
    return [...new Map(all.map((message) => [message.id, message])).values()].sort((a, b) => a.seq - b.seq);
  });

  const unresolvedTarget = () => !!props.sessionId && props.sessionId !== 'new' && !session();
  const optimisticSend = createBotOptimisticSend({
    botId: () => props.bot.id,
    sessionId: selected,
    isArchived: () => Boolean(props.bot.archived || session()?.archived || unresolvedTarget()),
    isBurningAnnotations: commands.burningAnnotations,
    isRemote: () => remote.isRemote(),
    language,
    persistedTranscript,
    authoritativeRuns: () => runs.data(),
    activeRun: () => derived.activeRun(),
    hasPendingAskUser: () => derived.hasPendingAskUser(),
    draft,
    setDraft,
    stagedAttachments,
    setStagedAttachments,
    stagedAnnotations,
    setStagedAnnotations,
    replyTo,
    setReplyTo,
    resolveAttachmentsWithBurnIn: commands.resolveAttachmentsWithBurnIn,
    onAnnotationBurnFailed: () => {
      commands.setStarterSending(false);
      showNotice(t('desktop.bots.failedToRenderImageAnnotations'), undefined, 'error');
    },
    onBeforeSendClear: () => {
      commands.setStarterSending(false);
      toast.dismiss('quick-new-return');
    },
    pinToBottom: () => {
      unreadAnchor.clearForActiveSession();
      scrollController.pinToBottom();
    },
    onSessionResolved: (botIdAtSend, resolvedSessionId) => {
      if (resolvedSessionId !== selected() || !props.sessionId) {
        go(resolveContextAwareSessionRoute('bot', botIdAtSend, resolvedSessionId));
      }
    },
  });
  const transcript = optimisticSend.transcript;

  const unreadAnchor = createDesktopSessionUnreadAnchor({
    sessionKey: () => {
      const sid = selected();
      return sid ? `${props.bot.id}:${sid}` : undefined;
    },
    session,
    latestReplyAt: () => session()?.lastAssistantMessageAt,
    sessionsLoading: () => sessions.loading(),
    candidates: () =>
      transcript().map((msg) => ({
        id: msg.id,
        createdAt: msg.createdAt,
        isUnreadCandidate: msg.role === 'assistant' && msg.kind !== 'compaction',
      })),
  });

  const derived = useBotSessionDerivedState({
    bot: () => props.bot,
    session,
    selectedSessionId: selected,
    runs: () => runs.data(),
    mergeOptimisticRuns: optimisticSend.mergeRuns,
    transcript,
    turnChanges: () => turnChanges.data(),
    controlActions: () => controlActions.data(),
    liveAttentions: () => liveAttentions.data(),
    modelsDirectory: () => models.data(),
    modelsOfflineFallback: () => models.offlineFallback(),
    isRemote: () => remote.isRemote(),
    canManage: () => remote.canManage(),
    activeHostId: () => remote.activeHost()?.hostId,
    hostOnline: () => remote.activeHost()?.connectionState.kind === 'online',
    language,
  });

  const quickNew = createBotQuickNewSessionController({
    botId: () => props.bot.id,
    hostKey: () => remote.activeHost()?.hostId ?? 'local',
    canCreate: canCreateSession,
    selectedSessionId: selected,
    session,
    inProgress: derived.inProgress,
    queuedCount: () => derived.queuedRuns().length,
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

  const resolvingDefaultSession = () => !props.sessionId && selected() === undefined && sessions.loading();

  // Synchronize per-(host, botId, sessionId) drafts BEFORE shortcuts/deep-link handoffs run so
  // switching BOTs saves the old draft & restores the target draft first, then lets incoming
  // `stageBotDraft` / `stashComposerHandoff` payloads populate the target BOT composer cleanly.
  createEffect(
    () => ({
      host: remote.activeHost()?.hostId ?? 'local',
      botId: props.bot.id,
      sid: selected(),
      resolving: resolvingDefaultSession(),
    }),
    ({ sid, resolving }) => {
      if (resolving) {
        if (quickNew.suspendForBotSwitch()) {
          setSideEntries([]);
          setSideQuote(undefined);
          commands.setOlder([]);
          commands.setOlderCursor(undefined);
        }
        return;
      }
      if (quickNew.syncActiveSession(sid)) {
        setSideEntries([]);
        setSideQuote(undefined);
        commands.setOlder([]);
        commands.setOlderCursor(undefined);
      }
    },
  );

  const shortcuts = useBotPageShortcutsAndDeepLinks({
    botId: () => props.bot.id,
    routeSessionId: () => props.sessionId,
    selectedSessionId: selected,
    resolvingDefaultSession,
    hostScope: () => remote.activeHost()?.hostId ?? 'local',
    isRemote: () => remote.isRemote(),
    canCreateSession,
    transcript,
    language,
    draft,
    setDraft,
    setStagedAttachments,
    isPanelOpen: () => props.panel.open,
    togglePanel: () => props.panel.toggle(),
    startQuickNew: () => quickNew.startQuickNew(),
    focusInput: () => input?.focus(),
    getScrollEl: () => scroll,
    getVirtualHandle: () => virtualHandle,
  });

  const navTurns = createMemo(() => deriveBotTranscriptNavTurns(transcript()));
  const navGuide = createConversationNavGuide({
    sessionKey: () => (selected() ? `${props.bot.id}:${selected()}` : undefined),
    turns: navTurns,
    hasOlder: () => commands.cursor() !== undefined,
    onLoadOlder: () => commands.showOlder(),
    scrollController,
    findBarOpen: shortcuts.findOpen,
    adapter: createVirtualConversationNavAdapter({
      resolveIndex: (msgId, fallback) => virtualHandle?.resolveIndex(msgId) ?? fallback,
      getItemStart: (index) => virtualHandle?.getItemStart(index) ?? null,
      scrollToIndex: (index, opts) => virtualHandle?.scrollToIndex(index, opts),
      onKeepMessageChange: setNavKeepMessageId,
    }),
    refreshKey: () => {
      const items = transcript();
      const tail = items.at(-1);
      return `${items.length}:${derived.inProgress() ? '1' : '0'}:${tail?.id ?? ''}`;
    },
  });

  // Reset transient per-BOT UI state cleanly when reusing the mounted `BotPage` instance across BOT switches.
  createKeyedEffect(
    () => props.bot.id,
    () => {
      setDelegationsOpen(false);
      setPreviewTarget(undefined);
      setInspectDiff(undefined);
      setRewindTarget(undefined);
      setDraggingOver(false);
      setInspectorMenuAnchor(undefined);
      setEditing(false);
      setInviteOpen(false);
      setRightRailMode('inspector');
      setInspectorTab('overview');
      setInspectorSubpage('none');
      setArchiveConfirm(false);
      setArchiveError(undefined);
      setDeleteConfirm(false);
      setSideEntries([]);
      setSideQuote(undefined);
      setSidePendingQuestion(undefined);
      setNavKeepMessageId(null);
      setPinnedAtBottom(true);
      split.setSecondarySessionId(undefined);
      split.setFocusedPane('primary');
      shortcuts.setFindOpen(false);
      shortcuts.setFindQuery('');
      commands.setDismissedFailedRunId(null);
      commands.setStarterSending(false);
      commands.loadOlder.clearError();
      action.clearError();
      stopAction.clearError();
    },
  );

  createEffect(
    () => [props.bot.id, selected()] as const,
    ([botId, sid]) => {
      commands.compactAction.clearError();
      optimisticSend.clearSendError();
      reportFocusedBotConversation(invoke, botId, sid);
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

  createEffect(
    () => split.splitActive(),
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
      const interimLen = derived.interim().length;
      const run = derived.activeRun();
      const streamingMarker = run
        ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}:${run.stepNotes?.length ?? 0}:${run.steeredInputs?.length ?? 0}`
        : '';
      olderReclaim.sync({
        olderCount: commands.older().length,
        totalMessageCount: items.length,
        isPinnedAtBottom: pinnedAtBottom(),
        isVirtualized: virtualHandle?.isVirtualized() ?? false,
        hasActiveRun: Boolean(run),
        loadingOlder: commands.loadOlder.pending(),
        hasJumpOrSearchHighlight: Boolean(shortcuts.findOpen() || shortcuts.activeMatchId()),
        hasReplyQuote: Boolean(replyTo()),
        shareSelectMode: share.selectMode(),
        hasActiveTextSelection: hasNonCollapsedWindowSelection(),
      });
      const latest = derived.latestRun();
      const tailChrome = `${!run && isFailedDisplayRun(latest) ? latest!.id : ''}:${derived.hasPendingAskUser() ? '1' : ''}`;
      return {
        sessionKey: sid ? `${props.bot.id}:${sid}` : undefined,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
        initialAnchorMessageId: unreadAnchor.unreadDividerMessageId(),
        initialReady: unreadAnchor.initialReady(),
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

  useHistoryJump({
    kind: 'bot',
    entityId: () => props.bot.id,
    sessionId: selected,
    items: persistedTranscript,
    cursor: commands.cursor,
    loading: () => messages.loading() || sessions.loading(),
    prepend: (items, cursor) => {
      commands.setOlder((current) => [...items, ...current]);
      commands.setOlderCursor(cursor ?? null);
    },
  });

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

  const windowFocused = useDocumentVisibleFocused();
  useForegroundAutoMarkRead({
    kind: 'bot',
    entityId: () => props.bot.id,
    sessionId: selected,
    unread: () => resolveSessionUnreadFlag(session(), session()?.lastAssistantMessageAt),
    latestReplyAt: () => resolveSessionLatestReadActivityAt(session(), session()?.lastAssistantMessageAt),
    windowFocused,
  });

  function deleteMessage(message: ConversationMessage) {
    const sid = selected();
    if (!sid || derived.inProgress() || props.bot.archived || session()?.archived) return;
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

  useSessionTypingSignal({
    botId: () => props.bot.id,
    sessionId: selected,
    draft,
    hasActiveTasks: () => (activeDelegations.data()?.length ?? 0) > 0,
    onMergeAssist: (prompt) => setDraft(prompt),
  });

  const renderPrimaryFooter = () => (
    <Show when={!share.selectMode()} fallback={<DesktopShareSelectionBar controller={share} />}>
      <InlineAttentionCard
        sessionRuns={derived.sessionRuns()}
        bot={props.bot}
        lineageScope={{ botId: props.bot.id, sessionId: selected() }}
      />
      <BotDelegationsStrip
        tasks={activeDelegations.data() ?? []}
        open={delegationsOpen()}
        pending={action.pending()}
        onToggle={() => setDelegationsOpen((open) => !open)}
        onCancelTask={(taskId) =>
          void action.execute(() => invoke('botTasks.cancel', { taskId }), undefined, {
            refreshScopes: BOT_REFRESH_SCOPES.cancelTask,
          })
        }
      />
      <Show when={unresolvedTarget() && !sessions.loading()}>
        <p role="alert">{t('errors.host.CONVERSATION_NOT_FOUND')}</p>
      </Show>
      <BotComposer
        bot={props.bot}
        botsById={botsById()}
        session={session()}
        projectId={session()?.projectId}
        models={models.data()}
        activeRun={derived.activeRun()}
        pendingAskUser={derived.hasPendingAskUser()}
        queuedRuns={derived.queuedRuns()}
        userHistory={derived.userHistory()}
        draft={draft()}
        setDraft={setDraft}
        stagedAttachments={stagedAttachments()}
        setStagedAttachments={setStagedAttachments}
        stagedAnnotations={stagedAnnotations()}
        onAnnotateAttachment={(att) => setPreviewTarget({ attachment: att, annotate: true })}
        onRemoveAttachment={quickNew.removeStagedAttachment}
        replyTo={replyTo()}
        surfaceBlocks={derived.composerSurfaceBlocks()}
        onClearReply={() => setReplyTo(undefined)}
        onSend={optimisticSend.send}
        onSteer={commands.steer}
        onNotice={showNotice}
        onSideQuestion={(q) => openSideQuestion(q ? { question: q } : undefined)}
        onStop={() => {
          const current = derived.activeRun();
          if (current && current.status !== 'cancelling') {
            void stopAction.execute(() => invoke('runs.cancel', { runId: current.id }), undefined, {
              refreshScopes: BOT_REFRESH_SCOPES.cancelRun,
            });
          }
        }}
        onNewConversation={() => quickNew.startQuickNew()}
        onSplitQueuedToNewSession={canCreateSession() ? quickNew.splitQueuedToNewSession : undefined}
        onCompact={(focus) => commands.compactSession(focus)}
        onTogglePlanMode={commands.togglePlanMode}
        compacting={commands.compactAction.pending() && commands.compactingSessionId() === selected()}
        planMode={Boolean(session()?.planMode)}
        onExport={() => commands.exportSession()}
        onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
        inputRef={(el) => {
          input = el;
        }}
        composerHandleRef={(handle) => {
          composerHandle = handle;
        }}
        pending={action.pending() || commands.burningAnnotations() || unresolvedTarget()}
        error={optimisticSend.sendError() ?? action.error() ?? commands.compactAction.error()}
      />
      <BotTerminalHost
        botId={props.bot.id}
        workspacePath={props.bot.workspacePath}
        open={shortcuts.terminalOpen()}
        remoteActive={remote.isRemote()}
        onClose={() => shortcuts.setTerminalOpen(false)}
      />
    </Show>
  );

  const isCenteredEmptyStage = createMemo(() => {
    const failedRun = derived.latestRun();
    const hasVisibleFailedRun = isFailedDisplayRun(failedRun) && failedRun!.id !== commands.dismissedFailedRunId();
    return (
      !split.splitActive() &&
      !unresolvedTarget() &&
      !props.bot.archived &&
      !session()?.archived &&
      !messages.loading() &&
      !sessions.loading() &&
      !messages.error() &&
      !sessions.error() &&
      !runs.error() &&
      !hasVisibleFailedRun &&
      transcript().length === 0 &&
      !derived.interim() &&
      !derived.inProgress() &&
      !shortcuts.terminalOpen() &&
      !shortcuts.findOpen()
    );
  });

  const renderPrimaryTranscript = () => (
    <>
      <BotFindBar
        open={shortcuts.findOpen()}
        query={shortcuts.findQuery()}
        matchCount={shortcuts.findMatches().length}
        activeIndex={shortcuts.findIndex()}
        inputRef={(el) => {
          shortcuts.setFindInput(el);
        }}
        onQueryChange={shortcuts.setFindQuery}
        onPrev={() =>
          shortcuts.setFindIndex((i) => (i - 1 + shortcuts.findMatches().length) % shortcuts.findMatches().length)
        }
        onNext={() => shortcuts.setFindIndex((i) => (i + 1) % shortcuts.findMatches().length)}
        onClose={() => {
          shortcuts.setFindOpen(false);
          shortcuts.setFindQuery('');
        }}
      />

      <BotTranscriptBody
        bot={props.bot}
        botsById={botsById()}
        session={session()}
        sessionId={selected()}
        splitActive={split.splitActive()}
        queryError={messages.error() ?? sessions.error() ?? runs.error()}
        loading={messages.loading() || sessions.loading()}
        hasOlder={commands.cursor() !== undefined}
        loadOlderPending={commands.loadOlder.pending()}
        loadOlderError={commands.loadOlder.error()}
        onRetryQueries={() => {
          messages.refresh();
          sessions.refresh();
          runs.refresh();
        }}
        onLoadOlder={commands.showOlder}
        transcript={transcript()}
        runsById={derived.runsById()}
        changeSetsByRunId={derived.changeSetsByRunId()}
        controlActionsByRunId={derived.controlActionsByRunId()}
        lastUserMessageId={derived.lastUserMessageId()}
        lastAssistantMessageId={derived.lastAssistantMessageId()}
        inProgress={derived.inProgress()}
        interim={derived.interim()}
        activeRun={derived.displayActiveRun()}
        latestRun={derived.latestRun()}
        dismissedFailedRunId={commands.dismissedFailedRunId()}
        botLiveState={derived.botLiveState()}
        isStepCommittedConnection={derived.isStepCommittedConnection()}
        starterSending={commands.starterSending()}
        actionPending={action.pending()}
        findMatchSet={shortcuts.findMatchSet()}
        activeMatchId={shortcuts.activeMatchId()}
        onSendStarterPrompt={commands.sendStarterPrompt}
        onOpenMemoryPanel={openMemoryPanel}
        onReply={(msg) => {
          setReplyTo(msg);
          queueMicrotask(() => input?.focus());
        }}
        onFork={commands.forkMessage}
        onRewind={(msg) => setRewindTarget(msg)}
        onRetryRun={commands.retryRun}
        onEditResend={commands.editAndResend}
        onEditFailedUserDraft={(text) => {
          setDraft(text);
          input?.focus();
        }}
        onDelete={deleteMessage}
        onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
        onOpenLocalPath={(rawPath) => localFilePreview.openLocalPath(rawPath)}
        onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
        onSideQuestion={(quote) => openSideQuestion(quote ? { quote } : undefined)}
        onA2uiAction={commands.handleA2uiAction}
        onSendMessage={(text) => optimisticSend.send(text, [])}
        onInsertDraft={(text) => {
          setDraft((prev) => (prev ? `${prev}\n${text}` : text));
          queueMicrotask(() => input?.focus());
        }}
        onDismissFailedRun={(runId) => commands.setDismissedFailedRunId(runId)}
        onNotice={showNotice}
        modelSetupBannerMode={derived.modelSetupBannerMode()}
        share={share}
        onStepsCollapse={() => scrollController.restoreFollowTailIfAtBottom()}
        getScrollElement={() => scroll}
        scrollController={scrollController}
        pinnedAtBottom={pinnedAtBottom()}
        centeredEmptyStage={isCenteredEmptyStage()}
        navKeepMessageId={navKeepMessageId()}
        unreadDividerMessageId={unreadAnchor.unreadDividerMessageId()}
        hasActiveDecision={derived.hasPendingAskUser()}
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
          forceInspectorOverlay={split.splitActive()}
          splitBody={split.splitActive()}
          mainRef={split.bindMainHost}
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
              <Avatar bot={props.bot} size="small" state={derived.botLiveState()} alive hoverWake />
            </AvatarPickerPopover>
          }
          mark={<Avatar bot={props.bot} size="small" state={derived.botLiveState()} alive hoverWake />}
          headerCenter={
            <SessionPopover
              triggerVariant="titlePill"
              titleLabel={props.bot.name}
              sessionTitle={session()?.title}
              sessionTitleSource={session()?.titleSource}
              titleNaming={session()?.titleNaming}
              canCreate={canCreateSession()}
              mark={<Avatar bot={props.bot} size="small" state={derived.botLiveState()} alive hoverWake />}
              bot={props.bot}
              sessions={sessions.data() ?? []}
              projects={props.projects}
              selected={selected()}
              draftSessionId={draft().trim() ? selected() : undefined}
              canSplit={split.canSplit()}
              secondarySessionId={split.splitActive() ? split.secondarySessionId() : undefined}
              onSelect={quickNew.selectSession}
              onOpenSplit={split.openSplitSession}
              onStopSession={(sid) => {
                const targetRun = findStoppableSessionRun(runs.data() ?? [], props.bot.id, sid);
                if (targetRun) {
                  void action.execute(() => invoke('runs.cancel', { runId: targetRun.id }), undefined, {
                    refreshScopes: BOT_REFRESH_SCOPES.cancelRun,
                  });
                }
              }}
              onCompactSession={(sid) => commands.compactSession(undefined, sid)}
              onExport={(sid, copyOnly) => commands.exportSession(sid, copyOnly)}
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
              terminalOpen={shortcuts.terminalOpen() && !remote.isRemote()}
              sideQuestionActive={props.panel.open && rightRailMode() === 'side_question'}
              onToggleTerminal={() => shortcuts.setTerminalOpen((v) => !v)}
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
                derived.botLiveState() === 'waiting' ||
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
              liveState={derived.botLiveState()}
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
              onOpenLocalPath={(rawPath) => localFilePreview.openLocalPath(rawPath)}
              onInsertFileMention={insertFileMention}
            />
          }
          scrollStageRef={(element) => {
            outerStage = element;
            if (!split.splitActive()) {
              navGuide.bindStage(element);
            }
          }}
          scrollRef={(element) => {
            outerScroll = element;
            if (!split.splitActive()) {
              scroll = element;
              scrollController.attach(element);
              navGuide.bindScroller(element);
              virtualHandle?.notifyScrollElementChanged();
            }
          }}
          scrollOverlay={
            <Show when={!split.splitActive()}>
              <ConversationNavOverlay guide={navGuide} />
              <JumpToBottomPill
                visible={
                  !pinnedAtBottom() && !isCenteredEmptyStage() && (transcript().length > 0 || derived.inProgress())
                }
                streaming={derived.inProgress()}
                onJump={() => scrollController.pinToBottom()}
              />
            </Show>
          }
          footer={<Show when={!split.splitActive()}>{renderPrimaryFooter()}</Show>}
          centeredEmptyStage={isCenteredEmptyStage()}
          emptyStageScopeKey={`${props.bot.id}:${selected() ?? 'new'}`}
          emptyTail={
            <>
              <Show when={!remote.isRemote() && !split.splitActive()}>
                <SavedTaskActions />
              </Show>
              <Show when={!split.splitActive() && (props.bot.starterPrompts?.length ?? 0) > 0}>
                {/* Intentionally cap the centered empty launchpad grid to a balanced 2×2 (4 cards max). */}
                <div class="empty-stage-starters" role="group" aria-label={t('desktop.bots.starterPrompts')}>
                  <For each={(props.bot.starterPrompts ?? []).slice(0, 4)}>
                    {(prompt) => (
                      <button
                        type="button"
                        class="empty-stage-starter-card"
                        disabled={commands.starterSending() || action.pending()}
                        onClick={() => commands.sendStarterPrompt(prompt)}
                      >
                        <Icon name="sparkles" size="sm" />
                        <span>{prompt}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </>
          }
        >
          <Show when={split.splitActive()} fallback={renderPrimaryTranscript()}>
            <BotSplitWorkspace
              bot={props.bot}
              botsById={botsById()}
              primarySession={session()}
              primarySessionId={selected()}
              secondarySessionId={split.secondarySessionId()!}
              sessions={sessions.data() ?? []}
              mergedRuns={derived.mergedBotRuns()}
              models={models.data()}
              splitRatio={split.splitRatio()}
              draggingSplit={split.draggingSplit()}
              focusedPane={split.focusedPane()}
              navGuide={navGuide}
              primaryTranscript={renderPrimaryTranscript()}
              primaryFooter={renderPrimaryFooter()}
              onFocusPane={split.setFocusedPane}
              onStartSplitResize={split.startSplitResize}
              onSelectSecondarySession={(nextId) => {
                if (nextId === selected()) return;
                split.setSecondarySessionId(nextId);
              }}
              onSwapWithPrimary={split.swapSplitPanes}
              onCloseSecondary={() => {
                split.setSecondarySessionId(undefined);
                split.setFocusedPane('primary');
              }}
              onInnerStageRef={(element) => {
                innerStage = element;
                if (split.splitActive()) {
                  navGuide.bindStage(element);
                }
              }}
              onInnerScrollRef={(element) => {
                innerScroll = element;
                if (split.splitActive()) {
                  scroll = element;
                  scrollController.attach(element);
                  navGuide.bindScroller(element);
                  virtualHandle?.notifyScrollElementChanged();
                }
              }}
              onPreviewAttachment={(att, annotate) => setPreviewTarget({ attachment: att, annotate })}
              onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
              onSideQuestion={(quote) => openSideQuestion(quote ? { quote } : undefined)}
              onNotice={showNotice}
            />
          </Show>
        </WorkspaceLayout>

        <Show when={dropOverlayPresence.mounted()}>
          <div
            class="drop-overlay"
            data-state={dropOverlayPresence.state()}
            aria-hidden="true"
            onAnimationEnd={dropOverlayPresence.onAnimationEnd}
          >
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
          quickNew.saveDraftAnnotations(attId, items);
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
      <ChatLocalFilePreviewHost controller={localFilePreview} />
    </>
  );
}
