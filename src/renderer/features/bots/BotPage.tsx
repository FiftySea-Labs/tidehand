import { resolveBotAvatar, resolveEntityAvatarState, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { ModelSelection, Run } from '../../../shared/host';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { go, href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canEditBotAvatarForHost } from '../../app/remote-privilege-gates';
import { matchesAppShortcut } from '../../app/shortcuts';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast, type ToastTone } from '../../ui/toast';
import type { ModelDirectory } from '../settings/model-types';
import type { A2uiUserAction } from '../../shared/execution/a2ui';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import type { ImageAnnotationItem } from '../../../shared/image-annotation';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { runToAvatarSnapshot } from '../../shared/avatar/live-state';
import { Avatar } from './Avatar';
import { BotComposer } from './BotComposer';
import { formatCompactTokens } from './ContextGauge';
import {
  consumeComposerHandoff,
  consumeJumpMessageIf,
  OPEN_INSPECTOR_FILES_STORAGE_KEY,
} from '../library/library-helpers';
import type { BotInspectorSubpage } from './BotInspector';
import { consumeInspectorSectionFromHash, highlightInspectorTarget } from '../../shared/inspector/inspector-anchor';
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
import { isInternalProactiveReflectionRun, isUserQueuedMessageRun, selectActiveSessionRun } from './queued-run-utils';
import { fileToBase64 } from './file-helpers';
import { BotDelegationsStrip } from './page/BotDelegationsStrip';
import { BotFindBar } from './page/BotFindBar';
import { BotInspectorActions, BotInspectorLeading, BotInspectorRailContent } from './page/BotInspectorChrome';
import { BotPageModals } from './page/BotPageModals';
import { BotTranscriptBody } from './page/BotTranscriptBody';
import {
  dispatchBotA2uiAction,
  exportBotSessionMarkdown,
  resolveAttachmentsWithBurnIn as resolveBurnedAttachments,
} from './page/bot-page-actions';
import { createRemoteBotRunOverlay, mergeRemoteRunOverlay } from './page/createRemoteRunOverlay';
import { createBotConversationQueries } from './page/remote-bot-open';
import { SecondarySessionPane } from './SecondarySessionPane';
import { SessionPopover } from './SessionPopover';
import type { SideQuestionEntry } from './SideQuestionView';
import { consumeBotDraft } from '../../shared/execution/run-detail/run-detail-utils';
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

const UNCERTAIN_STEER_ERROR_RE =
  /^(?:TRANSPORT_(?:CLOSED|ABORTED|DISCONNECTED)|SESSION_CLOSED|RPC_TIMEOUT|TIMEOUT|REMOTE_RESULT_UNKNOWN|HOST_OFFLINE|REMOTE_(?:HOST_)?OFFLINE|RELAY_UNAVAILABLE|NETWORK_ERROR|SOCKET_CLOSED|CONNECTION_(?:CLOSED|LOST)|DISCONNECTED|RECONNECTING|NOT_CONNECTED|SERVICE_UNAVAILABLE|UNAVAILABLE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH)$/;
const isUncertainSteerError = (err: unknown): boolean => {
  const code = err instanceof HostFailure ? err.code : (err as { code?: unknown } | null)?.code;
  return typeof code !== 'string' || !code.trim() || UNCERTAIN_STEER_ERROR_RE.test(code.trim().toUpperCase());
};

export function BotPage(props: { bot: Bot; sessionId?: string; panel: WorkspacePanel }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const { sessions, selected, session, messages, turnChanges, controlActions } = createBotConversationQueries(
    remote,
    () => props.bot.id,
    () => props.sessionId,
  );
  const runs = createHostQuery<Run[]>('runs.list', () => ({ botId: props.bot.id, limit: 30 }), true);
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
  const [inspectorSubpage, setInspectorSubpage] = createSignal<BotInspectorSubpage>('none');
  createKeyedEffect(
    () => props.bot.id,
    (botId) => {
      let cleanupHighlight: (() => void) | undefined;
      const applyInspectorDeepLink = () => {
        const section = consumeInspectorSectionFromHash('bot', botId);
        if (!section) return false;
        setRightRailMode('inspector');
        if (!props.panel.open) props.panel.toggle();
        if (section === 'workspace') {
          setInspectorSubpage('workspace');
        } else if (section === 'capabilities' || section === 'shell') {
          setInspectorSubpage('capabilities');
        } else {
          setInspectorSubpage('none');
        }
        cleanupHighlight?.();
        cleanupHighlight = highlightInspectorTarget(section);
        return true;
      };
      if (!applyInspectorDeepLink()) {
        setInspectorSubpage('none');
      }
      const onHashChange = () => {
        applyInspectorDeepLink();
      };
      window.addEventListener('hashchange', onHashChange);
      return () => {
        window.removeEventListener('hashchange', onHashChange);
        cleanupHighlight?.();
      };
    },
    { skipInitial: false },
  );
  const allBots = createHostQuery<Bot[]>('bots.list', () => ({ includeArchived: false }));
  const botsById = createMemo(() => new Map((allBots.data() ?? []).map((item) => [item.id, item])));
  const botGroups = createHostQuery<BotGroup[]>('botGroups.list', () => ({}));
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [archiveError, setArchiveError] = createSignal<unknown>();
  const [deleteConfirm, setDeleteConfirm] = createSignal(false);
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal('');
  const [findIndex, setFindIndex] = createSignal(0);
  const [rightRailMode, setRightRailMode] = createSignal<'inspector' | 'side_question'>('inspector');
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
  const scrollController = createChatScrollController();
  onCleanup(() => scrollController.dispose());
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
    () => {
      compactAction.clearError();
    },
  );

  // Measure available workspace width so split view strictly enforces the >= 1040px gate.
  let mainHostObserver: ResizeObserver | undefined;
  onCleanup(() => {
    mainHostObserver?.disconnect();
    mainHostObserver = undefined;
  });

  function bindMainHost(el: HTMLElement) {
    _mainHostEl = el;
    mainHostObserver?.disconnect();
    mainHostObserver = undefined;
    const target = el.parentElement ?? el;
    setWorkspaceWidth(target.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    mainHostObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? target.clientWidth;
      setWorkspaceWidth(Math.round(width));
    });
    mainHostObserver.observe(target);
  }

  // Consume any diagnosis draft staged from Run Detail when opening or switching to this BOT.
  createEffect(
    () => ({ botId: props.bot.id, sessionParam: props.sessionId }),
    ({ botId }) => {
      const staged = consumeBotDraft(botId);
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
  const botLiveState = createMemo(() => {
    const list = (runs.data() ?? []).filter((run) => !isInternalProactiveReflectionRun(run));
    if (!props.bot.archived && hasScopedPendingAttention(liveAttentions.data(), list, { botId: props.bot.id })) {
      return 'waiting' as const;
    }
    return resolveEntityAvatarState({
      runs: list.map((run) => runToAvatarSnapshot(run, { selected: true })),
      archived: props.bot.archived,
    });
  });

  const cursor = () => (olderCursor() === undefined ? messages.data()?.nextBeforeSeq : (olderCursor() ?? undefined));
  const transcript = createMemo(() => {
    const all = [...older(), ...(messages.data()?.items ?? [])];
    return [...new Map(all.map((message) => [message.id, message])).values()].sort((a, b) => a.seq - b.seq);
  });

  const navTurns = createMemo(() => deriveBotTranscriptNavTurns(transcript()));
  const navGuide = createConversationNavGuide({
    sessionKey: () => (selected() ? `${props.bot.id}:${selected()}` : undefined),
    turns: navTurns,
    hasOlder: () => cursor() !== undefined,
    onLoadOlder: () => showOlder(),
    scrollController,
    findBarOpen: findOpen,
    refreshKey: () => {
      const items = transcript();
      const tail = items.at(-1);
      return `${items.length}:${inProgress() ? '1' : '0'}:${tail?.id ?? ''}:${tail?.text.length ?? 0}`;
    },
  });

  const { remoteLiveByRun } = createRemoteBotRunOverlay({
    botId: () => props.bot.id,
    runs: () => runs.data() ?? [],
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
  });

  const sessionRuns = createMemo(() => {
    const id = selected();
    if (!id) return [] as Run[];
    const liveOverlay = remoteLiveByRun();
    return (runs.data() ?? [])
      .filter(
        (item) =>
          !isInternalProactiveReflectionRun(item) &&
          item.request.executor.kind === 'bot' &&
          item.request.executor.id === props.bot.id &&
          item.request.target.sessionId === id,
      )
      .map((item) => mergeRemoteRunOverlay(item, liveOverlay[item.id]))
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const changeSetsByRunId = createMemo(() => new Map((turnChanges.data() ?? []).map((cs) => [cs.runId, cs])));
  const controlActionsByRunId = createMemo(() => groupControlActionsByRunId(controlActions.data()));
  const activeRun = () => selectActiveSessionRun(sessionRuns(), activeRunStatuses);
  const displayActiveRun = createMemo(() => {
    const scope = { botId: props.bot.id, sessionId: selected() };
    return resolveSessionDisplayActiveRun(activeRun(), sessionRuns(), liveAttentions.data(), scope);
  });
  const hasPendingAskUser = createMemo(() =>
    hasScopedPendingAskUser(liveAttentions.data(), sessionRuns(), { botId: props.bot.id, sessionId: selected() }),
  );
  const queuedRuns = () => {
    const current = activeRun();
    return sessionRuns()
      .filter((r) => isUserQueuedMessageRun(r) && r.id !== current?.id)
      .sort((a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt) || a.createdAt - b.createdAt);
  };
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
  const userHistory = createMemo(() =>
    [...transcript()]
      .reverse()
      .filter((item) => item.role === 'user' && item.text.trim())
      .map((item) => item.text),
  );

  const findMatches = createMemo(() => {
    const q = findQuery().trim().toLowerCase();
    if (!q) return [] as string[];
    return transcript()
      .filter((msg) => msg.text.toLowerCase().includes(q))
      .map((msg) => msg.id);
  });
  const findMatchSet = createMemo(() => new Set(findMatches()));
  const activeMatchId = () => findMatches()[findIndex()];

  const onGlobalKeyDown = (event: KeyboardEvent) => {
    if (document.body.dataset.shortcutRecording === 'true') return;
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
      if (!list?.length) return;
      let jumpId: string | null = null;
      try {
        jumpId = sessionStorage.getItem('tidehand:jump-session');
      } catch {
        /* ignore */
      }
      if (jumpId && list.some((s) => s.id === jumpId)) {
        try {
          sessionStorage.removeItem('tidehand:jump-session');
        } catch {
          /* ignore */
        }
        if (selected() !== jumpId) go(`bots/${props.bot.id}/${jumpId}`);
      }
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

  // Honor Library or Read Aloud message jump only once the target session has loaded
  // and its transcript contains the target message, avoiding premature consumption during switches.
  createEffect(
    () => ({ sessionId: selected() ?? '', loading: messages.loading(), items: transcript() }),
    ({ loading, items }) => {
      if (loading || items.length === 0 || !scroll) return;
      const targetMsgId = consumeJumpMessageIf((id) => items.some((m) => m.id === id));
      if (!targetMsgId) return;
      requestAnimationFrame(() => {
        const node = scroll?.querySelector(`[data-message-id="${CSS.escape(targetMsgId)}"]`);
        if (node) {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
          node.classList.remove('library-jump-highlight');
          node.classList.add('library-jump-highlight');
          setTimeout(() => node.classList.remove('library-jump-highlight'), 1700);
        }
      });
    },
  );

  const needsModelSetup = () => {
    const dir = models.data();
    return Boolean(dir && Array.isArray(dir.connections) && dir.connections.length === 0);
  };

  const isStepCommittedConnection = createMemo(() => {
    const dir = models.data();
    if (!dir) return false;
    const sel = session()?.modelOverride ?? props.bot.selection ?? dir.botSelection ?? dir.selection;
    if (!sel) return false;
    if (sel.kind === 'direct') {
      return (
        dir.connections.find((c) => c.id === sel.connectionId)?.pluginCapabilities?.streamingMode === 'step-committed'
      );
    }
    const route = dir.routes.find((r) => r.id === sel.routeId);
    const firstCandidateId = route?.candidates.find((c) => c.enabled !== false)?.connectionId;
    if (!firstCandidateId) return false;
    return (
      dir.connections.find((c) => c.id === firstCandidateId)?.pluginCapabilities?.streamingMode === 'step-committed'
    );
  });

  createEffect(
    () => ({ q: findQuery(), total: findMatches().length }),
    () => {
      setFindIndex(0);
    },
  );

  createEffect(
    () => activeMatchId(),
    (targetId) => {
      if (!targetId || !scroll) return;
      const node = scroll.querySelector(`[data-message-id="${CSS.escape(targetId)}"]`);
      node?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
    if (!splitContainerEl) return;
    event.preventDefault();
    setDraggingSplit(true);
    const rect = splitContainerEl.getBoundingClientRect();
    const onMove = (e: PointerEvent) => {
      if (rect.width <= 0) return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplitRatio(Math.max(35, Math.min(65, Math.round(pct * 10) / 10)));
    };
    const onUp = () => {
      setDraggingSplit(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  createEffect(
    () => props.sessionId,
    (_, previous) => {
      if (previous !== undefined) {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        setSideEntries([]);
        setSideQuote(undefined);
      }
      setOlder([]);
      setOlderCursor(undefined);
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
      }
      if (targetStage) {
        navGuide.bindStage(targetStage);
      }
    },
  );

  createEffect(
    () => {
      const sid = selected();
      const items = transcript();
      const last = items.at(-1);
      const interimLen = interim().length;
      const run = activeRun();
      const streamingMarker = run ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}` : '';
      return {
        sessionKey: sid ? `${props.bot.id}:${sid}` : undefined,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
        tailKey: last
          ? `${last.id}:${last.seq}:${interimLen}:${streamingMarker}`
          : `interim:${interimLen}:${streamingMarker}`,
      };
    },
    (snapshot) => {
      scrollController.update(snapshot);
    },
  );

  function selectSession(id: string) {
    setDraft('');
    setStagedAttachments([]);
    setStagedAnnotations({});
    setReplyTo(undefined);
    go(`bots/${props.bot.id}/${id}`);
    queueMicrotask(() => input?.focus());
  }

  function removeStagedAttachment(attachmentId: string) {
    setStagedAttachments((list) => list.filter((item) => item.id !== attachmentId));
    setStagedAnnotations((prev) => {
      if (!(attachmentId in prev)) return prev;
      const next = { ...prev };
      delete next[attachmentId];
      return next;
    });
  }

  function saveDraftAnnotations(attachmentId: string, items: ImageAnnotationItem[]) {
    setStagedAnnotations((prev) => {
      const next = { ...prev };
      if (items.length) next[attachmentId] = items;
      else delete next[attachmentId];
      return next;
    });
  }

  async function resolveAttachmentsWithBurnIn(attachmentIds: string[]): Promise<string[]> {
    const annMap = stagedAnnotations();
    if (!attachmentIds.some((id) => (annMap[id]?.length ?? 0) > 0)) return attachmentIds;
    setBurningAnnotations(true);
    try {
      return await resolveBurnedAttachments({
        botId: props.bot.id,
        attachmentIds,
        annotationsByAttachmentId: annMap,
        invoke,
      });
    } finally {
      setBurningAnnotations(false);
    }
  }

  const windowFocused = useDocumentVisibleFocused();

  // Automatically mark unread completed conversations as read when opened/viewed
  // while the window is visible and actively focused.
  createEffect(
    () => {
      const cur = session();
      const hasUnreadMessage = Boolean(
        cur?.lastAssistantMessageAt && (!cur.lastReadAt || cur.lastAssistantMessageAt > cur.lastReadAt),
      );
      const unread =
        typeof cur?.runtimeSummary?.hasUnreadMessage === 'boolean'
          ? cur.runtimeSummary.hasUnreadMessage
          : Boolean(cur?.runtimeSummary?.unreadDone) || hasUnreadMessage;
      return {
        sid: selected(),
        unread,
        active: windowFocused(),
      };
    },
    ({ sid, unread, active }) => {
      if (!sid || !unread || !active) return;
      void invoke('conversations.markRead', { botId: props.bot.id, sessionId: sid })
        .then(() => refreshHostViews())
        .catch(() => {});
    },
  );

  function togglePlanMode() {
    const sid = selected();
    if (!sid || props.bot.archived || session()?.archived) return;
    const nextEnabled = !session()?.planMode;
    void action.execute(
      () => invoke('conversations.setPlanMode', { botId: props.bot.id, sessionId: sid, enabled: nextEnabled }),
      () => {
        refreshHostViews();
        showNotice(nextEnabled ? t('common.session.planModeOn') : t('common.session.planModeOff'));
      },
    );
  }

  async function send(
    messageText: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
  ): Promise<boolean> {
    if (
      (!messageText.trim() && !attachmentIds.length && !(contextRefs?.length ?? 0)) ||
      props.bot.archived ||
      session()?.archived ||
      burningAnnotations()
    )
      return false;
    const replyId = replyTo()?.id;
    let succeeded = false;
    await action.execute(
      async () => {
        let finalIds = attachmentIds;
        try {
          finalIds = await resolveAttachmentsWithBurnIn(attachmentIds);
        } catch {
          setStarterSending(false);
          showNotice(t('desktop.bots.failedToRenderImageAnnotations'), undefined, 'error');
          throw new Error('ANNOTATION_BURN_FAILED');
        }
        return invoke<{ sessionId: string; runId: string }>('conversations.send', {
          botId: props.bot.id,
          sessionId: selected(),
          requestId: requestId(),
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
          ...(contextRefs?.length ? { contextRefs } : {}),
          ...(replyId ? { replyToMessageId: replyId } : {}),
          ...(!selected() && sessionModelOverride ? { sessionModelOverride } : {}),
        });
      },
      (result) => {
        succeeded = true;
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        setStarterSending(false);
        scrollController.pinToBottom();
        if (result.sessionId !== selected() || !props.sessionId) go(`bots/${props.bot.id}/${result.sessionId}`);
        refreshHostViews();
      },
    );
    return succeeded;
  }

  const steerOutbox = new Map<string, string>();
  async function steer(messageText: string, attachmentIds: string[]): Promise<boolean> {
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
        refreshHostViews();
        if (result.delivery === 'steered') {
          showNotice(t('desktop.bots.steeredActiveTurn2'), undefined, 'success');
        } else if (result.delivery === 'queued' && result.reason === 'STEER_UNSUPPORTED') {
          showNotice(t('desktop.bots.engineDoesNotSupportMid'), undefined, 'warning');
        } else if (result.delivery === 'queued') {
          showNotice(t('desktop.bots.queuedFirstForNextTurn'));
        }
      },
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
      () =>
        invoke('conversations.retry', {
          botId: props.bot.id,
          runId,
          requestId: requestId(),
        }),
      refreshHostViews,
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
        refreshHostViews();
      },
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
        refreshHostViews();
      },
    );
  }

  function forkMessage(message: ConversationMessage) {
    const sid = selected();
    if (!sid || props.bot.archived) return;
    void action.execute(
      () =>
        invoke<Conversation>('conversations.fork', {
          botId: props.bot.id,
          sessionId: sid,
          fromMessageId: message.id,
        }),
      (forked) => {
        refreshHostViews();
        selectSession(forked.id);
        showNotice(
          t('desktop.bots.forkedInto', { title: forked.title }),
          canSplit() ? { label: t('desktop.bots.compareSideBySide'), onClick: () => openSplitSession(sid) } : undefined,
          'success',
        );
      },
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
        (result) => {
          refreshHostViews();
          if (typeof result?.beforeTokens === 'number' && typeof result?.afterTokens === 'number') {
            showNotice(
              t('desktop.bots.contextCompactedDelta', {
                before: formatCompactTokens(result.beforeTokens),
                after: formatCompactTokens(result.afterTokens),
              }),
              undefined,
              'success',
            );
          } else {
            showNotice(t('desktop.bots.contextCompacted'), undefined, 'success');
          }
        },
      )
      .finally(() => {
        if (compactingSessionId() === sid) setCompactingSessionId(undefined);
      });
  }

  function exportSession(targetSessionId?: string) {
    const sid = targetSessionId ?? selected();
    if (!sid) return;
    void action.execute(async () => {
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
    });
  }

  async function handleA2uiAction(messageId: string, act: A2uiUserAction, summary: string, blockId: string) {
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const result = await dispatchBotA2uiAction({
      botId: props.bot.id,
      sessionId: selected(),
      messageId,
      act,
      summary,
      blockId,
      requestId: requestId(),
      invoke,
    });
    scrollController.pinToBottom();
    if (result.sessionId !== selected() || !props.sessionId) {
      go(`bots/${props.bot.id}/${result.sessionId}`);
    }
    refreshHostViews();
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
          scroll.scrollTop += scroll.scrollHeight - previousHeight;
        });
      },
    );
  }

  async function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDraggingOver(false);
    if (props.bot.archived || session()?.archived) return;
    const files = [...(event.dataTransfer?.files ?? [])];
    for (const file of files) {
      try {
        const base64 = await fileToBase64(file);
        const meta = await invoke<AttachmentMeta>('attachments.stageFromData', {
          botId: props.bot.id,
          name: file.name || `dropped-${Date.now()}`,
          mimeType: file.type || undefined,
          base64,
        });
        setStagedAttachments((list) => [...list, meta]);
      } catch {
        // Ignore unreadable dropped items gracefully.
      }
    }
  }

  const renderPrimaryFooter = () => (
    <>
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
            () => {
              activeDelegations.refresh();
              refreshHostViews();
            },
          )
        }
      />
      <BotComposer
        bot={props.bot}
        session={session()}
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
        onClearReply={() => setReplyTo(undefined)}
        onSend={send}
        onSteer={steer}
        onNotice={showNotice}
        onSideQuestion={(q) => openSideQuestion(q ? { question: q } : undefined)}
        onStop={() => {
          const current = activeRun();
          if (current && current.status !== 'cancelling') {
            void stopAction.execute(() => invoke('runs.cancel', { runId: current.id }), refreshHostViews);
          }
        }}
        onNewConversation={() => selectSession('new')}
        onCompact={(focus) => compactSession(focus)}
        onTogglePlanMode={togglePlanMode}
        compacting={compactAction.pending() && compactingSessionId() === selected()}
        planMode={Boolean(session()?.planMode)}
        onExport={() => exportSession()}
        onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
        inputRef={(el) => {
          input = el;
        }}
        pending={action.pending() || burningAnnotations()}
        error={action.error() ?? compactAction.error()}
      />
    </>
  );

  const renderPrimaryTranscript = () => (
    <>
      <Show when={needsModelSetup()}>
        <div class="cold-start-banner" role="status">
          <span class="cold-start-copy">
            <Icon name="cpu" />
            <span>{t('desktop.bots.connectAnAiModelProvider')}</span>
          </span>
          <a class="cold-start-link" href={href('settings/models')}>
            <span>{t('desktop.bots.configureModel')}</span>
            <Icon name="next" />
          </a>
        </div>
      </Show>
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
      />
    </>
  );

  return (
    <>
      <div
        class={['bot-drop-host', { 'is-dragging': draggingOver() }]}
        onDragOver={(e) => {
          if (e.dataTransfer?.types.includes('Files')) {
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
                  () => {
                    refreshHostViews();
                  },
                );
              }}
            >
              <Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />
            </AvatarPickerPopover>
          }
          mark={<Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />}
          headerCenter={
            <SessionPopover
              triggerVariant="titlePill"
              titleLabel={props.bot.name}
              sessionTitle={session()?.title}
              mark={<Avatar bot={props.bot} size="small" state={botLiveState()} alive hoverWake />}
              bot={props.bot}
              sessions={sessions.data() ?? []}
              selected={selected()}
              draftSessionId={draft().trim() ? selected() : undefined}
              canSplit={canSplit()}
              secondarySessionId={splitActive() ? secondarySessionId() : undefined}
              onSelect={selectSession}
              onOpenSplit={openSplitSession}
              onStopSession={(sid) => {
                const sessionActiveRuns = (runs.data() ?? []).filter(
                  (r) =>
                    r.request.executor.kind === 'bot' &&
                    r.request.executor.id === props.bot.id &&
                    r.request.target.sessionId === sid &&
                    activeRunStatuses.has(r.status),
                );
                const targetRun = sessionActiveRuns.find((r) => r.status !== 'queued') ?? sessionActiveRuns[0];
                if (targetRun) {
                  void action.execute(() => invoke('runs.cancel', { runId: targetRun.id }), refreshHostViews);
                }
              }}
              onCompactSession={(sid) => {
                compactSession(undefined, sid);
              }}
              onExport={(sid) => exportSession(sid)}
              onPromoteToFlow={() => {
                setDraft(t('desktop.bots.pleaseDistillTheWorkflowWe'));
                queueMicrotask(() => input?.focus());
              }}
            />
          }
          actions={
            <IconButton
              class={['outlined', { 'is-active': props.panel.open && rightRailMode() === 'side_question' }]
                .filter(Boolean)
                .join(' ')}
              icon="help"
              label={t('desktop.bots.sideQuestion')}
              onClick={() => {
                if (props.panel.open && rightRailMode() === 'side_question') {
                  props.panel.toggle();
                } else {
                  openSideQuestion();
                }
              }}
            />
          }
          inspectorActions={
            <BotInspectorActions
              bot={props.bot}
              sessionId={session()?.id}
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
              <SecondarySessionPane
                bot={props.bot}
                botsById={botsById()}
                sessionId={secondarySessionId()!}
                primarySessionId={selected()}
                sessions={sessions.data() ?? []}
                runs={runs.data() ?? []}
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
        allBots={allBots.data() ?? []}
        botGroups={botGroups.data() ?? []}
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
      />
    </>
  );
}
