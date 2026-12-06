import { resolveBotAvatar, resolveEntityAvatarState, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { deriveTurnNavEntries, type StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { ControlActionRecord, Run } from '../../../shared/host';
import { EntityActionMenu } from '../../app/EntityActionMenu';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  desktopBridge,
  HostFailure,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { go, href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { matchesAppShortcut } from '../../app/shortcuts';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import type { ModelDirectory } from '../settings/model-types';
import { formatA2uiActionMessage, type A2uiUserAction } from '../../shared/execution/a2ui';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import { ChatTurnErrorCard } from '../../shared/execution/ChatTurnErrorCard';
import { MobileActionsCard } from '../../shared/execution/MobileActionsCard';
import { ProactiveFeedbackCard } from '../../shared/execution/ProactiveFeedbackCard';
import { AttachmentPreviewModal } from '../../shared/execution/AttachmentPreviewModal';
import { annotatedFileName, burnAnnotationsToPng } from '../../shared/execution/annotation-burn-in';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../shared/image-annotation';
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
import { BotEditor, DeleteBotModal } from './BotEditor';
import { BotInspector, type BotInspectorSubpage } from './BotInspector';
import { consumeInspectorSectionFromHash, highlightInspectorTarget } from '../../shared/inspector/inspector-anchor';
import { GroupCreateForm } from '../groups/GroupCreateModal';
import type { BotGroup } from '../groups/live-types';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../shared/execution/McpAppFrame';
import { MessageItem } from './MessageItem';
import { formatInlinePreviewText, isUserQueuedMessageRun } from './queued-run-utils';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import { RewindPreviewModal } from './RewindPreviewModal';
import { SecondarySessionPane } from './SecondarySessionPane';
import { SessionPopover } from './SessionPopover';
import { SideQuestionView, type SideQuestionEntry } from './SideQuestionView';
import { TurnDiffModal } from '../../shared/execution/TurnDiffModal';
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

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('READ_FAILED'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export function BotPage(props: { bot: Bot; sessionId?: string; panel: WorkspacePanel }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const sessions = createHostQuery<Conversation[]>(
    'conversations.list',
    () => ({ botId: props.bot.id, includeArchived: true }),
    true,
  );
  // Default to the latest active manual chat session so opening a BOT resumes smoothly.
  const defaultSessionId = () => {
    const list = sessions.data() ?? [];
    return (
      list.find((s) => !s.archived && (!s.purpose || s.purpose === 'chat'))?.id ?? list.find((s) => !s.archived)?.id
    );
  };
  const selected = () => (props.sessionId === 'new' ? undefined : (props.sessionId ?? defaultSessionId()));
  const session = () => sessions.data()?.find((item) => item.id === selected());
  const messages = createHostQuery<ConversationPage>(
    'conversations.page',
    () => (selected() ? { botId: props.bot.id, sessionId: selected(), limit: 50 } : undefined),
    true,
  );
  const runs = createHostQuery<Run[]>('runs.list', () => ({ botId: props.bot.id, limit: 30 }), true);
  const turnChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () => (selected() ? { botId: props.bot.id, sessionId: selected() } : undefined),
    true,
  );
  const controlActions = createHostQuery<ControlActionRecord[]>(
    'controlActions.list',
    () => (selected() ? { botId: props.bot.id, sessionId: selected() } : undefined),
    true,
  );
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
  const [notice, setNotice] = createSignal<{ text: string; actionLabel?: string; onAction?: () => void }>();
  const [rightRailMode, setRightRailMode] = createSignal<'inspector' | 'side_question'>('inspector');
  const [sideEntries, setSideEntries] = createSignal<SideQuestionEntry[]>([]);
  const [sideQuote, setSideQuote] = createSignal<string>();
  const [sidePendingQuestion, setSidePendingQuestion] = createSignal<string>();
  const [workspaceWidth, setWorkspaceWidth] = createSignal(0);
  const [secondarySessionId, setSecondarySessionId] = createSignal<string>();
  const [splitRatio, setSplitRatio] = createSignal(50);
  const [draggingSplit, setDraggingSplit] = createSignal(false);
  const [focusedPane, setFocusedPane] = createSignal<'primary' | 'secondary'>('primary');
  const moreMenuId = createUniqueId();
  let moreMenuRef: HTMLDivElement | undefined;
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

  const botLiveState = createMemo(() => {
    const list = runs.data() ?? [];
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

  const [remoteLiveByRun, setRemoteLiveByRun] = createSignal<
    Record<string, { text?: string; reasoning?: string; status?: Run['status'] }>
  >({});

  // Subscribe to remote BOT session & active run streaming topics when viewing a remote host.
  createEffect(
    () => ({
      isRemote: remote.isRemote(),
      hostId: remote.activeHost()?.hostId,
      botId: props.bot.id,
      activeRunIds: (runs.data() ?? [])
        .filter((r) => activeRunStatuses.has(r.status))
        .slice(0, 4)
        .map((r) => r.id),
    }),
    ({ isRemote, botId, activeRunIds }) => {
      if (!isRemote || !desktopBridge()) return;
      const topics = [`bot:${botId}:sessions`, ...activeRunIds.map((id) => `run:${id}`)];
      void invoke('remoteClients.setViewedTopics', { topics }).catch(() => {});
    },
  );

  onCleanup(() => {
    if (remote.isRemote() && desktopBridge()) {
      void invoke('remoteClients.setViewedTopics', { topics: [] }).catch(() => {});
    }
  });

  // Merge ephemeral remote streaming run deltas into UI state without triggering full `runs.list` refetches.
  const unsubRemoteRunStream = desktopBridge()?.subscribe((event) => {
    const rt = event.runtime as
      | {
          kind?: string;
          hostId?: string;
          type?: string;
          payload?: Record<string, unknown>;
        }
      | undefined;
    if (rt?.kind !== 'remote_run_event') return;
    if (rt.hostId && rt.hostId !== remote.activeHost()?.hostId) return;
    const runId = typeof rt.payload?.runId === 'string' ? rt.payload.runId : '';
    if (!runId) return;
    if (rt.type === 'run.settled') {
      setRemoteLiveByRun((prev) => {
        if (!prev[runId]) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      return;
    }
    if (rt.type === 'run.delta' && typeof rt.payload?.text === 'string') {
      const deltaText = rt.payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, text: (cur.text ?? '') + deltaText } };
      });
      return;
    }
    if (rt.type === 'run.reasoning' && typeof rt.payload?.text === 'string') {
      const deltaReasoning = rt.payload.text;
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, reasoning: (cur.reasoning ?? '') + deltaReasoning } };
      });
      return;
    }
    if (rt.type === 'run.status' && typeof rt.payload?.status === 'string') {
      const nextStatus = rt.payload.status as Run['status'];
      setRemoteLiveByRun((prev) => {
        const cur = prev[runId] ?? {};
        return { ...prev, [runId]: { ...cur, status: nextStatus } };
      });
    }
  });
  onCleanup(() => unsubRemoteRunStream?.());

  const sessionRuns = createMemo(() => {
    const id = selected();
    if (!id) return [] as Run[];
    const liveOverlay = remoteLiveByRun();
    return (runs.data() ?? [])
      .filter(
        (item) =>
          item.request.executor.kind === 'bot' &&
          item.request.executor.id === props.bot.id &&
          item.request.target.sessionId === id,
      )
      .map((item) => {
        const overlay = liveOverlay[item.id];
        if (!overlay) return item;
        const mergedText = overlay.text
          ? item.text && overlay.text.startsWith(item.text)
            ? overlay.text
            : `${item.text ?? ''}${overlay.text}`
          : item.text;
        const mergedReasoning = overlay.reasoning
          ? item.reasoning && overlay.reasoning.startsWith(item.reasoning)
            ? overlay.reasoning
            : `${item.reasoning ?? ''}${overlay.reasoning}`
          : item.reasoning;
        return {
          ...item,
          ...(overlay.status ? { status: overlay.status } : {}),
          text: mergedText,
          ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
        };
      })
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
  const activeRun = () =>
    sessionRuns().find((r) => activeRunStatuses.has(r.status) && r.status !== 'queued') ??
    sessionRuns().find((r) => activeRunStatuses.has(r.status));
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
    const sel = props.bot.selection ?? dir.botSelection ?? dir.selection;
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

  function showNotice(text: string, action?: { label: string; onClick: () => void }) {
    const entry = { text, actionLabel: action?.label, onAction: action?.onClick };
    setNotice(entry);
    setTimeout(() => {
      if (notice() === entry) setNotice(undefined);
    }, 4200);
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

  /**
   * Atomically burns vector annotations into natural-resolution PNG copies before sending.
   * Enforces `burnFailure: 'abort'`: if any annotated image fails to burn or stage,
   * throws immediately so the message is NOT sent and all user draft/strokes stay intact.
   */
  async function resolveAttachmentsWithBurnIn(attachmentIds: string[]): Promise<string[]> {
    const annMap = stagedAnnotations();
    const needsBurn = attachmentIds.some((id) => (annMap[id]?.length ?? 0) > 0);
    if (!needsBurn) return attachmentIds;
    setBurningAnnotations(true);
    try {
      const resolved: string[] = [];
      for (const attId of attachmentIds) {
        const marks = annMap[attId];
        if (!marks?.length) {
          resolved.push(attId);
          continue;
        }
        const payload = await invoke<{ meta: AttachmentMeta; dataUrl?: string }>('attachments.read', {
          botId: props.bot.id,
          attachmentId: attId,
        });
        if (!payload.dataUrl) throw new Error('BURN_IN_SOURCE_UNAVAILABLE');
        const burned = await burnAnnotationsToPng(payload.dataUrl, marks);
        const summary = summarizeAnnotationRegions(marks);
        const staged = await invoke<AttachmentMeta>('attachments.stageFromData', {
          botId: props.bot.id,
          name: annotatedFileName(payload.meta.name),
          mimeType: 'image/png',
          base64: burned.base64,
          annotationSummary: summary,
          originalAttachmentId: attId,
        });
        resolved.push(staged.id);
      }
      return resolved;
    } finally {
      setBurningAnnotations(false);
    }
  }

  // Automatically mark unread completed conversations as read when opened/viewed.
  createEffect(
    () => {
      const cur = session();
      const hasUnreadMessage = Boolean(
        cur?.lastAssistantMessageAt && (!cur.lastReadAt || cur.lastAssistantMessageAt > cur.lastReadAt),
      );
      return {
        sid: selected(),
        unread: Boolean(cur?.runtimeSummary?.unreadDone) || hasUnreadMessage,
      };
    },
    ({ sid, unread }) => {
      if (!sid || !unread) return;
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
      () =>
        invoke('conversations.setPlanMode', {
          botId: props.bot.id,
          sessionId: sid,
          enabled: nextEnabled,
        }),
      () => {
        refreshHostViews();
        showNotice(nextEnabled ? t('common.session.planModeOn') : t('common.session.planModeOff'));
      },
    );
  }

  function send(messageText: string, attachmentIds: string[], contextRefs?: StructuredContextRef[]) {
    if (
      (!messageText.trim() && !attachmentIds.length && !(contextRefs?.length ?? 0)) ||
      props.bot.archived ||
      session()?.archived ||
      burningAnnotations()
    )
      return;
    const replyId = replyTo()?.id;
    void action.execute(
      async () => {
        let finalIds = attachmentIds;
        try {
          finalIds = await resolveAttachmentsWithBurnIn(attachmentIds);
        } catch {
          setStarterSending(false);
          showNotice(t('desktop.bots.failedToRenderImageAnnotations'));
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
        });
      },
      (result) => {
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
  }

  function steer(messageText: string, attachmentIds: string[]) {
    const sid = selected();
    if (!sid || !messageText.trim() || props.bot.archived || session()?.archived || burningAnnotations()) return;
    void action.execute(
      async () => {
        let finalIds = attachmentIds;
        try {
          finalIds = await resolveAttachmentsWithBurnIn(attachmentIds);
        } catch {
          showNotice(t('desktop.bots.failedToRenderImageAnnotations2'));
          throw new Error('ANNOTATION_BURN_FAILED');
        }
        return invoke<SteerDeliveryResult>('runs.steerActive', {
          botId: props.bot.id,
          sessionId: sid,
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
        });
      },
      (result) => {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        refreshHostViews();
        if (result.delivery === 'steered') {
          showNotice(t('desktop.bots.steeredActiveTurn2'));
        } else {
          showNotice(t('desktop.bots.engineDoesNotSupportMid'));
        }
      },
    );
  }

  function sendStarterPrompt(promptText: string) {
    if (starterSending() || action.pending() || inProgress() || props.bot.archived || session()?.archived) return;
    setStarterSending(true);
    send(promptText, []);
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
            );
          } else {
            showNotice(t('desktop.bots.contextCompacted'));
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
      const data = await invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
        botId: props.bot.id,
        sessionId: sid,
        includeSteps: true,
      });
      const saved = await invoke<{ saved: boolean; path?: string }>('files.saveText', {
        defaultName: data.fileName,
        content: data.markdown,
      }).catch(() => ({ saved: false }));
      if (saved.saved) {
        showNotice(t('desktop.bots.exported', { fileName: data.fileName }));
      } else {
        await navigator.clipboard?.writeText(data.markdown).catch(() => {});
        showNotice(t('desktop.bots.copiedMarkdownTranscriptToClipboard'));
      }
    });
  }

  async function handleA2uiAction(messageId: string, act: A2uiUserAction, summary: string, blockId: string) {
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const sid = selected();
    const payload = formatA2uiActionMessage(summary, act);
    const result = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: props.bot.id,
      sessionId: sid,
      requestId: requestId(),
      text: payload,
    });
    scrollController.pinToBottom();
    if (result.sessionId !== selected() || !props.sessionId) {
      go(`bots/${props.bot.id}/${result.sessionId}`);
    }
    if (sid && !blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        botId: props.bot.id,
        sessionId: sid,
        messageId,
        blockId,
        actionName: act.name,
        summary,
        values: act.context,
      }).catch(() => {});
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
      <Show when={notice()}>
        {(msg) => (
          <div class="chat-toast" role="status">
            <span class="chat-toast-row">
              <span>{msg().text}</span>
              <Show when={msg().actionLabel && msg().onAction}>
                <button
                  type="button"
                  class="chat-toast-btn"
                  onClick={() => {
                    msg().onAction?.();
                    setNotice(undefined);
                  }}
                >
                  {msg().actionLabel}
                </button>
              </Show>
            </span>
          </div>
        )}
      </Show>
      <InlineAttentionCard sessionRuns={sessionRuns()} bot={props.bot} />
      <Show when={(activeDelegations.data()?.length ?? 0) > 0}>
        <div class="delegations-strip">
          <button
            type="button"
            class="delegations-strip-pill"
            aria-expanded={delegationsOpen() ? 'true' : 'false'}
            onClick={() => setDelegationsOpen((open) => !open)}
          >
            <span class="delegations-dot" aria-hidden="true" />
            <span>{t('desktop.bots.delegationsRunning', { length0: activeDelegations.data()?.length ?? 0 })}</span>
            <Icon name={delegationsOpen() ? 'up' : 'down'} />
          </button>
          <Show when={delegationsOpen()}>
            <ul class="queue-list delegations-list">
              <For each={activeDelegations.data() ?? []}>
                {(task) => (
                  <li class="queue-item">
                    <span class="queue-item-text">
                      <strong>{task.targetBotName}</strong> · {formatInlinePreviewText(task.requestSummary)}
                    </span>
                    <div class="queue-item-actions">
                      <a
                        class="mini-icon-btn"
                        href={href(`runs/${task.childRunId}`)}
                        title={t('desktop.bots.viewDetails')}
                      >
                        <Icon name="next" />
                      </a>
                      <button
                        type="button"
                        class="mini-icon-btn danger"
                        disabled={action.pending()}
                        title={t('desktop.bots.stopDelegation')}
                        onClick={() =>
                          void action.execute(
                            () => invoke('botTasks.cancel', { taskId: task.id }),
                            () => {
                              activeDelegations.refresh();
                              refreshHostViews();
                            },
                          )
                        }
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
      <BotComposer
        bot={props.bot}
        session={session()}
        models={models.data()}
        activeRun={activeRun()}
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
      <Show when={findOpen()}>
        <div class="chat-find-bar" role="search" aria-label={t('desktop.bots.findInConversation')}>
          <Icon name="search" />
          <input
            ref={findInput}
            type="search"
            placeholder={t('desktop.bots.findInConversation2')}
            value={findQuery()}
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && findMatches().length > 0) {
                e.preventDefault();
                setFindIndex((i) =>
                  e.shiftKey ? (i - 1 + findMatches().length) % findMatches().length : (i + 1) % findMatches().length,
                );
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setFindOpen(false);
                setFindQuery('');
              }
            }}
          />
          <span class="chat-find-count muted">
            {findMatches().length ? `${findIndex() + 1} / ${findMatches().length}` : '0'}
          </span>
          <button
            type="button"
            class="mini-icon-btn"
            disabled={!findMatches().length}
            title={t('desktop.bots.previousMatch')}
            onClick={() => setFindIndex((i) => (i - 1 + findMatches().length) % findMatches().length)}
          >
            <Icon name="up" />
          </button>
          <button
            type="button"
            class="mini-icon-btn"
            disabled={!findMatches().length}
            title={t('desktop.bots.nextMatch')}
            onClick={() => setFindIndex((i) => (i + 1) % findMatches().length)}
          >
            <Icon name="down" />
          </button>
          <button
            type="button"
            class="mini-icon-btn"
            title={t('desktop.base.close')}
            onClick={() => {
              setFindOpen(false);
              setFindQuery('');
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>

      <div class={['transcript', { 'split-transcript': splitActive() }]}>
        <ErrorNotice
          error={messages.error() ?? sessions.error() ?? runs.error()}
          onRetry={() => {
            messages.refresh();
            sessions.refresh();
            runs.refresh();
          }}
        />
        <Loading active={messages.loading() || sessions.loading()} />
        <Show when={cursor() !== undefined}>
          <Action disabled={loadOlder.pending()} onClick={showOlder}>
            {t('desktop.bots.loadOlderMessages')}
          </Action>
        </Show>
        <ErrorNotice error={loadOlder.error()} />

        <Show
          when={transcript().length || interim() || inProgress()}
          fallback={
            <Show when={!messages.loading() && !sessions.loading()}>
              <Show
                when={(props.bot.starterPrompts?.length ?? 0) > 0 && !props.bot.archived}
                fallback={<Empty icon="chat" label={t('desktop.base.noConversation')} />}
              >
                <div class="starter-empty">
                  <Avatar bot={props.bot} size="large" state={botLiveState()} alive />
                  <h2>{props.bot.name}</h2>
                  <div class="starter-prompts" role="group" aria-label={t('desktop.bots.starterPrompts')}>
                    <For each={props.bot.starterPrompts}>
                      {(prompt) => (
                        <button
                          type="button"
                          class="starter-pill"
                          disabled={starterSending() || action.pending()}
                          onClick={() => sendStarterPrompt(prompt)}
                        >
                          {prompt}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </Show>
          }
        >
          <For each={transcript()}>
            {(message) => (
              <MessageItem
                bot={props.bot}
                botsById={botsById()}
                sessionId={selected()}
                message={message}
                run={message.runId ? runsById().get(message.runId) : undefined}
                turnChangeSet={
                  message.role === 'assistant' && message.runId ? changeSetsByRunId().get(message.runId) : undefined
                }
                controlActions={
                  message.role === 'assistant' && message.runId ? controlActionsByRunId().get(message.runId) : undefined
                }
                isLastUser={message.id === lastUserMessageId()}
                isLatestAssistant={message.id === lastAssistantMessageId()}
                busy={inProgress()}
                archived={props.bot.archived || session()?.archived}
                searchHit={findMatchSet().has(message.id)}
                searchActive={activeMatchId() === message.id}
                onReply={(msg) => {
                  setReplyTo(msg);
                  queueMicrotask(() => input?.focus());
                }}
                onFork={forkMessage}
                onRewind={(msg) => setRewindTarget(msg)}
                onRetry={retryRun}
                onEditResend={editAndResend}
                onDelete={deleteMessage}
                onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
                onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
                onSideQuestion={(quote) => openSideQuestion(quote ? { quote } : undefined)}
                onA2uiAction={handleA2uiAction}
                onMcpAppMessage={(text) => send(text, [])}
                onReadyContinue={(text) => send(text, [])}
                onInsertDraft={(text) => {
                  setDraft((prev) => (prev ? `${prev}\n${text}` : text));
                  queueMicrotask(() => input?.focus());
                }}
                onSelectSession={(targetSessionId) => go(`bots/${props.bot.id}/${targetSessionId}`)}
                onNotice={showNotice}
              />
            )}
          </For>

          <Show when={interim() || inProgress()}>
            <article class="message-bot is-streaming">
              <div class="message-copy">
                <div class="message-author">
                  <Avatar bot={props.bot} size="small" state={botLiveState()} />
                  <strong>{props.bot.name}</strong>
                  <Show when={activeRun()}>{(value) => <Status value={value().status} />}</Show>
                </div>
                <MessageSteps run={activeRun()} active hasFinalText={Boolean(interim().trim())} />
                <Show
                  when={interim()}
                  fallback={
                    <Show
                      when={
                        !activeRun()?.uiBlocks?.some((block) => block.kind === 'image_generation') &&
                        !activeRun()?.reasoning?.trim() &&
                        !(activeRun()?.steps?.length ?? 0)
                      }
                    >
                      <div class="message-streaming-wait">
                        <StreamingIndicator
                          label={
                            isStepCommittedConnection() ? t('desktop.settingsModels.stepCommittedWaiting') : undefined
                          }
                        />
                      </div>
                    </Show>
                  }
                >
                  <div class="message-bubble">
                    <MarkdownContent text={interim()} streaming />
                  </div>
                </Show>
                <Show when={(activeRun()?.uiBlocks?.length ?? 0) > 0}>
                  <div class="message-ui-blocks">
                    <For each={activeRun()?.uiBlocks}>
                      {(block) =>
                        block.kind === 'mcp_app' ? (
                          <McpAppFrame
                            botId={props.bot.id}
                            sessionId={selected()}
                            block={block}
                            onUserMessage={(text) => send(text, [])}
                          />
                        ) : block.kind === 'html_artifact' ? (
                          <HtmlArtifactFrame
                            title={block.title}
                            html={block.html}
                            initialHeight={block.height}
                            defaultView="preview"
                            onSendMessage={(text) => send(text, [])}
                            onInsertDraft={(text) => {
                              setDraft((prev) => (prev ? `${prev}\n${text}` : text));
                              queueMicrotask(() => input?.focus());
                            }}
                            onNotice={showNotice}
                          />
                        ) : block.kind === 'image_generation' ? (
                          <ImageGenerationBlock
                            block={block}
                            botId={props.bot.id}
                            onPreviewAttachment={(att) => setPreviewTarget({ attachment: att })}
                          />
                        ) : block.kind === 'mobile_actions' ? (
                          <MobileActionsCard block={block} onNotice={showNotice} />
                        ) : block.kind === 'proactive_feedback' ? (
                          <ProactiveFeedbackCard block={block} disabled onNotice={showNotice} />
                        ) : (
                          <A2uiCard block={block} disabled />
                        )
                      }
                    </For>
                  </div>
                </Show>
                <Show when={activeRun()}>
                  {(value) => (
                    <a class="message-meta-link" href={href(`runs/${value().id}`)}>
                      {t('desktop.base.runDetails')}
                    </a>
                  )}
                </Show>
              </div>
            </article>
          </Show>
        </Show>

        <Show when={latestRun()?.error && !inProgress() && dismissedFailedRunId() !== latestRun()?.id}>
          <Show when={latestRun()}>
            {(failed) => (
              <ChatTurnErrorCard
                run={failed()}
                retrying={action.pending()}
                onRetry={props.bot.archived || session()?.archived ? undefined : () => retryRun(failed().id)}
                onEditAndResend={
                  props.bot.archived || session()?.archived
                    ? undefined
                    : () => {
                        const previous = transcript().findLast((item) => item.role === 'user' && !!item.text)?.text;
                        if (previous) {
                          setDraft(previous);
                          input?.focus();
                        }
                      }
                }
                onDismiss={() => setDismissedFailedRunId(failed().id)}
                onSwitched={refreshHostViews}
              />
            )}
          </Show>
        </Show>
      </div>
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
            rightRailMode() === 'side_question' ? (
              <button
                type="button"
                class="inspector-header-back"
                onClick={() => {
                  setRightRailMode('inspector');
                  setSideEntries([]);
                  setSideQuote(undefined);
                }}
              >
                <Icon name="back" />
                <span>{t('desktop.nav.backToDetails')}</span>
              </button>
            ) : inspectorSubpage() !== 'none' ? (
              <button
                type="button"
                class="inspector-header-back is-subpage-title"
                onClick={() => setInspectorSubpage('none')}
              >
                <Icon name="back" />
                <span>
                  {inspectorSubpage() === 'capabilities'
                    ? t('desktop.execution.appsSkills')
                    : inspectorSubpage() === 'proactive'
                      ? t('desktop.operations.proactiveCheckin')
                      : t('desktop.execution.workspaceFolders')}
                </span>
              </button>
            ) : undefined
          }
          inspectorMark={
            <AvatarPickerPopover
              entity="bot"
              entityId={props.bot.id}
              name={props.bot.name}
              value={resolveBotAvatar(props.bot)}
              disabled={props.bot.archived}
              onChange={(next: EntityAvatarConfig) => {
                void action.execute(
                  () =>
                    invoke('bots.save', {
                      id: props.bot.id,
                      expectedVersion: props.bot.version,
                      name: props.bot.name,
                      role: props.bot.role,
                      avatar: next,
                      avatarColor: next.tone,
                    }),
                  () => {
                    refreshHostViews();
                  },
                );
              }}
            >
              <Avatar bot={props.bot} size="small" state={botLiveState()} alive />
            </AvatarPickerPopover>
          }
          mark={<Avatar bot={props.bot} size="small" state={botLiveState()} />}
          actions={
            <>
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
              <SessionPopover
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
            </>
          }
          inspectorActions={
            <Show when={rightRailMode() === 'inspector'}>
              <Show
                when={inspectorSubpage() === 'none'}
                fallback={
                  <Show when={inspectorSubpage() === 'capabilities'}>
                    <a
                      class="icon-button inspector-chrome-btn"
                      href={href('settings/mcp')}
                      title={t('desktop.execution.openGlobalCapabilities')}
                      aria-label={t('desktop.execution.openGlobalCapabilities')}
                    >
                      <Icon name="settings" />
                    </a>
                  </Show>
                }
              >
                <div class="inspector-more-wrap">
                  <button
                    type="button"
                    class="icon-button inspector-chrome-btn"
                    aria-haspopup="menu"
                    aria-expanded={inspectorMenuAnchor() ? 'true' : 'false'}
                    aria-label={t('common.action.moreActions')}
                    title={t('common.action.moreActions')}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (inspectorMenuAnchor()) {
                        setInspectorMenuAnchor(undefined);
                        return;
                      }
                      const rect = e.currentTarget.getBoundingClientRect();
                      setInspectorMenuAnchor({ x: rect.right - 216, y: rect.bottom + 6 });
                    }}
                  >
                    <Icon name="more" />
                  </button>
                  <Show when={inspectorMenuAnchor()}>
                    {(anchor) => (
                      <EntityActionMenu
                        target={{
                          kind: 'bot',
                          id: props.bot.id,
                          groupId: props.bot.groupId,
                          archived: props.bot.archived,
                        }}
                        anchor={anchor()}
                        sourceSessionId={session()?.id}
                        onClose={() => setInspectorMenuAnchor(undefined)}
                      />
                    )}
                  </Show>
                </div>
              </Show>
            </Show>
          }
          inspector={
            <Show when={props.panel.open}>
              <Show
                when={rightRailMode() === 'side_question'}
                fallback={
                  <BotInspector
                    bot={props.bot}
                    session={session()}
                    liveState={botLiveState()}
                    subpage={inspectorSubpage()}
                    onSubpageChange={setInspectorSubpage}
                  />
                }
              >
                <SideQuestionView
                  bot={props.bot}
                  sessionId={selected()}
                  entries={sideEntries()}
                  setEntries={setSideEntries}
                  quote={sideQuote()}
                  onClearQuote={() => setSideQuote(undefined)}
                  pendingQuestion={sidePendingQuestion()}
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
              </Show>
            </Show>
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

      <Show when={previewTarget()} keyed>
        {(target) => {
          const isDraft = stagedAttachments().some((item) => item.id === target.attachment.id);
          return (
            <AttachmentPreviewModal
              botId={props.bot.id}
              attachment={target.attachment}
              initialAnnotate={target.annotate}
              isDraftAttachment={isDraft}
              initialAnnotations={isDraft ? stagedAnnotations()[target.attachment.id] : undefined}
              onSaveDraftAnnotations={(attId, items) => {
                saveDraftAnnotations(attId, items);
                if (items.length) showNotice(t('desktop.bots.savedAnnotationMarks', { count: items.length }));
              }}
              onQuoteAnnotatedAttachment={(annotatedMeta) => {
                setStagedAttachments((list) => [...list, annotatedMeta]);
                showNotice(t('desktop.bots.annotatedCopyAttachedToComposer'));
                queueMicrotask(() => input?.focus());
              }}
              onClose={() => setPreviewTarget(undefined)}
            />
          );
        }}
      </Show>

      <Show when={inspectDiff()} keyed>
        {(target) => (
          <TurnDiffModal
            botId={props.bot.id}
            sessionId={selected()!}
            changeSet={target.changeSet}
            initialFile={target.initialFile}
            onClose={() => setInspectDiff(undefined)}
          />
        )}
      </Show>

      <Show when={rewindTarget()} keyed>
        {(target) => (
          <RewindPreviewModal
            botId={props.bot.id}
            sessionId={selected()!}
            message={target}
            onClose={() => setRewindTarget(undefined)}
            onCompleted={(result) => {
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
          />
        )}
      </Show>

      <Show when={inviteOpen()}>
        <Modal title={t('desktop.bots.startGroupChat')} onClose={() => setInviteOpen(false)}>
          <GroupCreateForm
            bots={allBots.data() ?? []}
            botGroups={botGroups.data() ?? []}
            sourceBotId={props.bot.id}
            sourceSessionId={session()?.id}
            onCancel={() => setInviteOpen(false)}
            onCreated={(gc) => {
              setInviteOpen(false);
              go(`groups/${gc.id}`);
            }}
          />
        </Modal>
      </Show>

      <Show when={editing()}>
        <Modal title={t('desktop.base.configure')} onClose={() => setEditing(false)}>
          <BotEditor
            bot={props.bot}
            onSave={() => {
              setEditing(false);
              refreshHostViews();
            }}
          />
        </Modal>
      </Show>

      <Show when={archiveConfirm()}>
        <Modal
          title={props.bot.archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
          onClose={() => setArchiveConfirm(false)}
        >
          <div class="live-stack">
            <p>
              {props.bot.archived ? t('desktop.bots.restoreThisBotToActive') : t('desktop.bots.archiveThisBotAndStop')}
            </p>
            <ErrorNotice error={archiveError()} />
            <div class="dialog-footer-actions">
              <Action
                onClick={() => {
                  setArchiveError(undefined);
                  setArchiveConfirm(false);
                }}
              >
                {t('desktop.base.cancel')}
              </Action>
              <CommandButton
                primary
                suppressInlineError
                onError={setArchiveError}
                action={props.bot.archived ? 'bots.restore' : 'bots.archive'}
                label={props.bot.archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
                input={() => ({ id: props.bot.id, expectedVersion: props.bot.version })}
                onSuccess={() => {
                  setArchiveConfirm(false);
                  if (props.bot.archived) go('bots/archived');
                }}
              />
            </div>
          </div>
        </Modal>
      </Show>
      <Show when={deleteConfirm()}>
        <DeleteBotModal
          bot={props.bot}
          onClose={() => setDeleteConfirm(false)}
          onDeleted={() => {
            setDeleteConfirm(false);
            go('');
          }}
        />
      </Show>
    </>
  );
}
