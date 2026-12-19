import { repairStreamingMarkdown } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ProjectQuickAction } from '../../../shared/projects';
import { createHostQuery, desktopBridge, invoke, refreshHostScopes, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from '../bots/files/file-format';
import type { Bot, ConversationMessage, ConversationPage } from '../bots/live-types';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectDetailResponse,
  ProjectRecord,
  ProjectTopTab,
} from './live-types';
import { ProjectStudioLanding } from './ProjectStudioLanding';

interface ActiveRunLike {
  id: string;
  status: string;
  request?: {
    executor?: { kind?: string; id?: string };
    target?: { sessionId?: string; groupSessionId?: string; groupChatId?: string };
  };
}

interface AttentionLike {
  id: string;
  version?: number;
  kind?: string;
  status?: string;
  title?: string;
  summary?: string;
  runId?: string;
  botId?: string;
  sessionId?: string;
  risk?: string;
}

export function ProjectChatPane(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  activeEntity: ProjectActiveEntity;
  onChangeEntity: (entity: ProjectActiveEntity) => void;
  activeSessionId?: string;
  onChangeSession: (sessionId: string | undefined) => void;
  selection: ProjectActiveSelection | undefined;
  actions?: readonly ProjectQuickAction[];
  inboxDir?: string;
  externalInsert?: { nonce: number; text?: string; fileRelPath?: string };
  onOpenTab?: (tab: ProjectTopTab) => void;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
  onFilesMutated?: () => void;
  chatMode: ProjectChatMode;
  onChangeChatMode: (mode: ProjectChatMode) => void;
  splitWidth?: number;
}) {
  const { t } = usePreferences();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const [captureDialog, setCaptureDialog] = createSignal<{ title: string; targetDir: string; text: string }>();
  const [draft, setDraft] = createSignal('');
  const [sending, setSending] = createSignal(false);
  const [replyQuote, setReplyQuote] = createSignal<string>();
  const [attachedRefs, setAttachedRefs] = createSignal<Array<{ relPath: string; label: string }>>([]);
  const [mentionOpen, setMentionOpen] = createSignal(false);
  const [mentionQuery, setMentionQuery] = createSignal('');
  const [mentionResults, setMentionResults] = createSignal<Array<{ relPath: string; title: string; name: string }>>([]);
  const [focusDismissedFor, setFocusDismissedFor] = createSignal<string>();
  const [nudgeDismissedFor, setNudgeDismissedFor] = createSignal<string>();
  const [nudge, setNudge] = createSignal<ProjectCrossTopicNudge>();
  const [floatOffset, setFloatOffset] = createSignal({ x: 0, y: 0 });
  const [draggingFloat, setDraggingFloat] = createSignal(false);
  const [dropActive, setDropActive] = createSignal(false);
  const [streamText, setStreamText] = createSignal('');
  const [streamReasoning, setStreamReasoning] = createSignal('');
  const [streamStep, setStreamStep] = createSignal('');
  const [streamingRunId, setStreamingRunId] = createSignal<string>();
  const [stepsExpanded, setStepsExpanded] = createSignal(false);
  const [highRiskConfirmId, setHighRiskConfirmId] = createSignal<string>();
  let streamEl: HTMLDivElement | undefined;
  let stopDragListeners: (() => void) | undefined;

  onCleanup(() => stopDragListeners?.());

  // Handle external inserts (selection AI synergy or "@ Mention in chat").
  createEffect(
    () => props.externalInsert?.nonce,
    () => {
      const ins = props.externalInsert;
      if (!ins) return;
      if (ins.fileRelPath) {
        const rel = ins.fileRelPath;
        setAttachedRefs((prev) =>
          prev.some((r) => r.relPath === rel) ? prev : [...prev, { relPath: rel, label: rel.split('/').pop() ?? rel }],
        );
      }
      if (ins.text) {
        setDraft((cur) => (cur.trim() ? `${cur}\n${ins.text}` : ins.text!));
      }
      if (props.chatMode === 'minimized') {
        props.onChangeChatMode('floating');
      }
    },
  );

  createEffect(
    () => switcherOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setSwitcherOpen(false);
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('.project-anchored-popover') || target?.closest('.project-entity-switcher-btn')) return;
        setSwitcherOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

  // Query project files for @ mention picker when open.
  createEffect(
    () => ({ open: mentionOpen(), q: mentionQuery(), pid: props.project.id }),
    ({ open, q, pid }) => {
      if (!open) return;
      let cancelled = false;
      void invoke<{ files: Array<{ relPath: string; title: string; name: string }> }>('projects.search', {
        projectId: pid,
        query: q,
        limit: 12,
      })
        .then((res) => {
          if (!cancelled) setMentionResults(res.files ?? []);
        })
        .catch(() => {
          if (!cancelled) setMentionResults([]);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const boundBots = createMemo(() => {
    const ids = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
    return props.bots.filter((b) => ids.has(b.id) && !b.archived);
  });
  const boundGroups = createMemo(() =>
    props.groupChats.filter((g) => props.project.groupChatIds?.includes(g.id) && !g.archived),
  );

  const currentBot = createMemo(() =>
    props.activeEntity.kind === 'bot' ? props.bots.find((b) => b.id === props.activeEntity.id) : undefined,
  );
  const currentGroup = createMemo(() =>
    props.activeEntity.kind === 'group' ? props.groupChats.find((g) => g.id === props.activeEntity.id) : undefined,
  );
  const currentName = () => currentBot()?.name ?? currentGroup()?.name ?? props.project.name;

  const projectConversations = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.list',
    () => ({ projectId: props.project.id, entityId: props.activeEntity.id, limit: 30 }),
    true,
  );

  const effectiveSessionId = createMemo(
    () => props.activeSessionId ?? projectConversations.data()?.conversations?.[0]?.sessionId,
  );

  const currentConvMeta = createMemo(() =>
    projectConversations.data()?.conversations?.find((c) => c.sessionId === effectiveSessionId()),
  );

  const botMessages = createHostQuery<ConversationPage>(
    'conversations.page',
    () =>
      props.activeEntity.kind === 'bot' && effectiveSessionId()
        ? { botId: props.activeEntity.id, sessionId: effectiveSessionId(), limit: 50 }
        : undefined,
    true,
  );

  const groupMessages = createHostQuery<{
    items?: Array<{ id: string; role?: string; text?: string; botId?: string; sender?: { kind?: string } }>;
  }>(
    'groupChats.messages.page',
    () =>
      props.activeEntity.kind === 'group' && effectiveSessionId()
        ? { groupChatId: props.activeEntity.id, groupSessionId: effectiveSessionId(), limit: 50 }
        : undefined,
    true,
  );

  const activeRunsQuery = createHostQuery<ActiveRunLike[] | { runs?: ActiveRunLike[] }>('runs.list', () => ({}), true);
  const attentionQuery = createHostQuery<AttentionLike[] | { items?: AttentionLike[] }>(
    'attention.list',
    () => ({}),
    true,
  );

  const activeRunForSession = createMemo<ActiveRunLike | undefined>(() => {
    const raw = activeRunsQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.runs ?? []);
    const sid = effectiveSessionId();
    if (!sid) return undefined;
    return list.find((r) => {
      if (r.status !== 'queued' && r.status !== 'running' && r.status !== 'waiting_input') return false;
      return r.request?.target?.sessionId === sid || r.request?.target?.groupSessionId === sid;
    });
  });

  const pendingApprovals = createMemo<AttentionLike[]>(() => {
    const raw = attentionQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.items ?? []);
    const sid = effectiveSessionId();
    const rid = activeRunForSession()?.id ?? streamingRunId();
    return list.filter(
      (item) => item.status === 'pending' && ((sid && item.sessionId === sid) || (rid && item.runId === rid)),
    );
  });

  // Subscribe to ephemeral local_run_event deltas so Project chat streams smoothly in real time.
  createEffect(
    () => ({ runId: activeRunForSession()?.id ?? streamingRunId(), sid: effectiveSessionId() }),
    ({ runId }) => {
      const bridge = desktopBridge();
      if (!bridge?.subscribe) return;
      const unsub = bridge.subscribe((payload: unknown) => {
        const evt = payload as {
          kind?: string;
          runId?: string;
          event?: { type?: string; payload?: Record<string, unknown> };
        };
        if (evt?.kind !== 'local_run_event') return;
        const targetRun = runId ?? streamingRunId();
        if (!targetRun || !evt.runId || evt.runId !== targetRun) return;
        const type = evt.event?.type;
        const p = evt.event?.payload ?? {};
        if (type === 'delta' && typeof p.text === 'string') {
          setStreamText((prev) => prev + p.text);
          queueMicrotask(() => {
            if (streamEl) streamEl.scrollTop = streamEl.scrollHeight;
          });
        } else if (type === 'reasoning_delta' && typeof p.text === 'string') {
          setStreamReasoning((prev) => prev + p.text);
        } else if (type === 'tool_start' && typeof p.name === 'string') {
          setStreamStep(`${p.name}`);
        } else if (type === 'step_note' && typeof p.text === 'string') {
          setStreamStep(p.text);
        } else if (type === 'settled') {
          setStreamingRunId(undefined);
          setStreamText('');
          setStreamReasoning('');
          setStreamStep('');
          botMessages.refresh();
          groupMessages.refresh();
          projectConversations.refresh();
          activeRunsQuery.refresh();
        }
      });
      return () => {
        if (typeof unsub === 'function') unsub();
      };
    },
  );

  // Clear stale stream buffer when session changes.
  createEffect(
    () => effectiveSessionId(),
    () => {
      setStreamText('');
      setStreamReasoning('');
      setStreamStep('');
      setStreamingRunId(undefined);
    },
  );

  const displayedMessages = createMemo<Array<{ id: string; role: string; text: string }>>(() => {
    if (props.activeEntity.kind === 'bot') {
      const items = (botMessages.data()?.items ?? []) as ConversationMessage[];
      return items.map((m) => ({ id: m.id, role: m.role, text: m.text ?? '' }));
    }
    return (groupMessages.data()?.items ?? []).map((m) => ({
      id: m.id,
      role: m.sender?.kind === 'user' || m.role === 'user' ? 'user' : 'assistant',
      text: m.text ?? '',
    }));
  });

  const resolveGroupMembers = (gc: GroupChat) =>
    gc.memberBotIds.map((id) => props.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b));

  // Evaluate cross-directory gentle nudge whenever the opened file changes.
  createEffect(
    () => ({ sel: props.selection, conv: currentConvMeta() }),
    ({ sel, conv }) => {
      if (sel?.kind !== 'file' || !conv) {
        setNudge(undefined);
        return;
      }
      let cancelled = false;
      void invoke<ProjectCrossTopicNudge>('projects.conversations.evaluateNudge', {
        sessionReferencedRelPaths: conv.referencedRelPaths,
        turnCount: Math.floor(conv.messageCount / 2),
        openedFileRelPath: sel.relPath,
      })
        .then((res) => {
          if (!cancelled) setNudge(res.shouldNudge ? res : undefined);
        })
        .catch(() => {
          if (!cancelled) setNudge(undefined);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const activeFocusRelPath = () => {
    const sel = props.selection;
    if (sel?.kind !== 'file') return undefined;
    if (focusDismissedFor() === sel.relPath) return undefined;
    return sel.relPath;
  };

  async function createFreshSession(): Promise<string | undefined> {
    if (props.activeEntity.kind === 'bot') {
      const res = await invoke<{ id?: string; session?: { id: string } }>('conversations.create', {
        botId: props.activeEntity.id,
      });
      const id = res.session?.id ?? res.id;
      if (id) {
        props.onChangeSession(id);
        projectConversations.refresh();
      }
      return id;
    }
    const res = await invoke<{ id?: string; session?: { id: string } }>('groupChats.sessions.create', {
      groupChatId: props.activeEntity.id,
    });
    const id = res.session?.id ?? res.id;
    if (id) {
      props.onChangeSession(id);
      projectConversations.refresh();
    }
    return id;
  }

  async function handleStopRun() {
    const rid = activeRunForSession()?.id ?? streamingRunId();
    if (!rid) return;
    try {
      await invoke('runs.cancel', { runId: rid });
      setStreamingRunId(undefined);
      setStreamText('');
      setStreamStep('');
      activeRunsQuery.refresh();
      toast.info(t('desktop.projects.runStopped'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleApprovalDecision(item: AttentionLike, decision: 'approve' | 'deny') {
    if (decision === 'approve' && item.risk === 'high' && highRiskConfirmId() !== item.id) {
      setHighRiskConfirmId(item.id);
      return;
    }
    setHighRiskConfirmId(undefined);
    try {
      await invoke('attention.respond', {
        attentionId: item.id,
        ...(typeof item.version === 'number' ? { expectedVersion: item.version } : {}),
        requestId: requestId(),
        decision: decision === 'approve' ? 'allow' : 'deny',
        ...(decision === 'approve' && item.risk === 'high' ? { confirmedHighRisk: true } : {}),
      });
      attentionQuery.refresh();
      refreshHostScopes(['attention_requests', 'runs']);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSend(overrideText?: string) {
    const raw = (overrideText ?? draft()).trim();
    if (!raw || sending()) return;
    setSending(true);
    try {
      let sid = effectiveSessionId();
      const convMeta = currentConvMeta();
      // Auto-rollover check when returning to an older multi-turn session.
      if (sid && convMeta && convMeta.messageCount >= 12) {
        try {
          const rollover = await invoke<{ shouldRollover: boolean }>('projects.conversations.evaluateRollover', {
            lastMessageAtMs: convMeta.updatedAt,
            turnCount: Math.floor(convMeta.messageCount / 2),
          });
          if (rollover.shouldRollover) {
            sid = await createFreshSession();
            toast.info(t('desktop.projects.rolloverNotice'));
          }
        } catch {
          // Non-fatal rollover check.
        }
      }
      if (!sid) sid = await createFreshSession();

      const focus = activeFocusRelPath();
      const refMap = new Map<string, { kind: 'file'; id: string; path: string; label: string }>();
      if (focus) {
        refMap.set(focus, { kind: 'file', id: focus, path: focus, label: focus.split('/').pop() ?? focus });
      }
      for (const r of attachedRefs()) {
        refMap.set(r.relPath, { kind: 'file', id: r.relPath, path: r.relPath, label: r.label });
      }
      const contextRefs = refMap.size > 0 ? [...refMap.values()] : undefined;
      const finalText = replyQuote() ? `> ${replyQuote()!.slice(0, 180)}\n\n${raw}` : raw;

      setStreamText('');
      setStreamReasoning('');
      setStreamStep('');

      if (props.activeEntity.kind === 'bot') {
        const res = await invoke<{ run?: { id?: string }; runId?: string }>('conversations.send', {
          botId: props.activeEntity.id,
          sessionId: sid,
          text: finalText,
          requestId: requestId(),
          ...(contextRefs ? { contextRefs } : {}),
        });
        const rid = res?.run?.id ?? res?.runId;
        if (rid) setStreamingRunId(rid);
        refreshHostScopes(['messages', 'bot_sessions', 'runs']);
        botMessages.refresh();
      } else {
        const res = await invoke<{ run?: { id?: string }; runId?: string }>('groupChats.send', {
          groupChatId: props.activeEntity.id,
          groupSessionId: sid,
          text: finalText,
          requestId: requestId(),
          ...(contextRefs ? { contextRefs } : {}),
        });
        const rid = res?.run?.id ?? res?.runId;
        if (rid) setStreamingRunId(rid);
        refreshHostScopes(['group_messages', 'group_sessions', 'runs']);
        groupMessages.refresh();
      }
      if (!overrideText) setDraft('');
      setReplyQuote(undefined);
      setAttachedRefs([]);
      projectConversations.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  function triggerQuickAction(action: ProjectQuickAction) {
    if (action.kind === 'prompt_bot' && action.promptTemplate) {
      setDraft(action.promptTemplate);
      return;
    }
    if (action.kind === 'capture_modal') {
      setCaptureDialog({
        title: action.label,
        targetDir: action.targetDir ?? props.inboxDir ?? '00-Inbox',
        text: '',
      });
      return;
    }
    if (action.kind === 'run_flow') {
      props.onOpenTab?.('flows');
      return;
    }
    if (action.kind === 'run_automation') {
      props.onOpenTab?.('schedules');
    }
  }

  async function submitCaptureDialog(e: Event) {
    e.preventDefault();
    const dlg = captureDialog();
    if (!dlg) return;
    const text = dlg.text.trim();
    if (!text) return;
    setCaptureDialog(undefined);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    try {
      await invoke('projects.files.createEntry', {
        projectId: props.project.id,
        parentRelDir: dlg.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: `# Capture ${stamp}\n\n${text}\n`,
      });
      props.onFilesMutated?.();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function startFloatingDrag(e: PointerEvent) {
    if (props.chatMode !== 'floating' || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    stopDragListeners?.();
    setDraggingFloat(true);
    const startX = e.clientX;
    const startY = e.clientY;
    const base = floatOffset();
    const maxLeft = -Math.max(0, window.innerWidth - 468);
    const maxTop = -Math.max(0, window.innerHeight - 630);
    const onMove = (ev: PointerEvent) => {
      setFloatOffset({
        x: Math.min(0, Math.max(maxLeft, base.x + (ev.clientX - startX))),
        y: Math.min(0, Math.max(maxTop, base.y + (ev.clientY - startY))),
      });
    };
    const cleanup = () => {
      setDraggingFloat(false);
      const cur = floatOffset();
      const snappedX = Math.abs(cur.x) < 48 ? 0 : Math.abs(cur.x - maxLeft) < 48 ? maxLeft : cur.x;
      const snappedY = Math.abs(cur.y) < 48 ? 0 : Math.abs(cur.y - maxTop) < 48 ? maxTop : cur.y;
      setFloatOffset({ x: snappedX, y: snappedY });
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopDragListeners = undefined;
    };
    stopDragListeners = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  function handleDragOver(e: DragEvent) {
    if (!isWorkspaceMentionDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    setDropActive(true);
  }

  function handleDrop(e: DragEvent) {
    setDropActive(false);
    const dropped = readWorkspaceMentionFromDrop(e.dataTransfer);
    if (!dropped) return;
    e.preventDefault();
    const rel = dropped.relPath;
    setAttachedRefs((prev) =>
      prev.some((r) => r.relPath === rel) ? prev : [...prev, { relPath: rel, label: dropped.name || rel }],
    );
  }

  const leadBot = createMemo(() => props.bots.find((b) => b.id === props.project.leadBotId));
  const filteredBots = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundBots().filter((b) => !q || b.name.toLowerCase().includes(q));
  };
  const filteredGroups = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundGroups().filter((g) => !q || g.name.toLowerCase().includes(q));
  };
  const isStreaming = () => Boolean(activeRunForSession() || streamingRunId() || streamText());
  const isEmptyStudio = () => displayedMessages().length === 0 && !isStreaming() && !props.selection;

  return (
    <Show
      when={props.chatMode !== 'minimized'}
      fallback={
        <button
          type="button"
          class={['project-chat-minimized-pill', { 'is-streaming': isStreaming() }]}
          onClick={() => props.onChangeChatMode('floating')}
        >
          <Show
            when={currentBot()}
            fallback={
              <Show when={currentGroup()}>
                {(gc) => <GroupAvatar members={resolveGroupMembers(gc())} size="small" />}
              </Show>
            }
          >
            {(bot) => <Avatar bot={bot()} size="sm" />}
          </Show>
          <span>{currentName()}</span>
          <Show when={isStreaming()} fallback={<Icon name="expand" size="xs" />}>
            <StreamingIndicator />
          </Show>
        </button>
      }
    >
      <section
        class={['project-chat-pane', `is-${props.chatMode}`, { 'is-dragging': draggingFloat() }]}
        style={
          props.chatMode === 'floating'
            ? { transform: `translate3d(${floatOffset().x}px, ${floatOffset().y}px, 0)` }
            : props.chatMode === 'split' && props.splitWidth
              ? { width: `${props.splitWidth}px` }
              : undefined
        }
        onDragOver={handleDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
        }}
        onDrop={handleDrop}
      >
        <div class="project-chat-topbar" onPointerDown={startFloatingDrag}>
          <div class="project-entity-cluster">
            <button
              type="button"
              class="project-avatar-btn"
              title={t('desktop.projects.editEntityInfo')}
              onClick={() => {
                if (props.activeEntity.kind === 'bot') go(`bots/${props.activeEntity.id}`);
                else go(`groups/${props.activeEntity.id}`);
              }}
            >
              <Show
                when={currentBot()}
                fallback={
                  <Show when={currentGroup()}>
                    {(gc) => <GroupAvatar members={resolveGroupMembers(gc())} size="small" />}
                  </Show>
                }
              >
                {(bot) => <Avatar bot={bot()} size="sm" />}
              </Show>
            </button>

            <button
              type="button"
              class="project-entity-switcher-btn"
              title={t('desktop.projects.switchEntity')}
              onClick={() => setSwitcherOpen((v) => !v)}
            >
              <span class="project-tree-name">{currentName()}</span>
              <Icon name="down" size="xs" />
            </button>

            <Show when={switcherOpen()}>
              <div class="project-anchored-popover">
                <div class="project-conv-search" style={{ padding: '4px 4px 6px' }}>
                  <input
                    type="search"
                    value={switcherQuery()}
                    placeholder={t('desktop.projects.switchEntity')}
                    onInput={(e) => setSwitcherQuery(e.currentTarget.value)}
                  />
                </div>
                <For each={filteredBots()}>
                  {(bot) => (
                    <button
                      type="button"
                      class={[
                        'project-popover-item',
                        { 'is-selected': props.activeEntity.kind === 'bot' && props.activeEntity.id === bot.id },
                      ]}
                      onClick={() => {
                        setSwitcherOpen(false);
                        props.onChangeEntity({ kind: 'bot', id: bot.id });
                        props.onChangeSession(undefined);
                      }}
                    >
                      <Avatar bot={bot} size="sm" />
                      <span class="project-tree-name">{bot.name}</span>
                    </button>
                  )}
                </For>
                <For each={filteredGroups()}>
                  {(gc) => (
                    <button
                      type="button"
                      class={[
                        'project-popover-item',
                        { 'is-selected': props.activeEntity.kind === 'group' && props.activeEntity.id === gc.id },
                      ]}
                      onClick={() => {
                        setSwitcherOpen(false);
                        props.onChangeEntity({ kind: 'group', id: gc.id });
                        props.onChangeSession(undefined);
                      }}
                    >
                      <GroupAvatar members={resolveGroupMembers(gc)} size="small" />
                      <span class="project-tree-name">{gc.name}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>

          <div class="project-file-actions">
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.newConversation')}
              onClick={() => void createFreshSession()}
            >
              <Icon name="plus" size="sm" />
            </button>
            <Show when={props.selection}>
              <button
                type="button"
                class="icon-button"
                title={t(props.chatMode === 'split' ? 'desktop.projects.modeFloating' : 'desktop.projects.modeSplit')}
                onClick={() => props.onChangeChatMode(props.chatMode === 'split' ? 'floating' : 'split')}
              >
                <Icon name={props.chatMode === 'split' ? 'layers' : 'split'} size="sm" />
              </button>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.modeMinimize')}
                aria-label={t('desktop.projects.modeMinimize')}
                onClick={() => props.onChangeChatMode('minimized')}
              >
                <Icon name="down" size="sm" />
              </button>
            </Show>
          </div>
        </div>

        <div ref={streamEl} class="project-chat-stream">
          <Show
            when={isEmptyStudio()}
            fallback={
              <div class="project-chat-measure">
                <Show when={currentConvMeta()?.hasHandoffSummary}>
                  <div class="project-rollover-rail">{t('desktop.projects.rolloverNotice')}</div>
                </Show>
                <For each={displayedMessages()}>
                  {(msg, idx) => (
                    <Show
                      when={msg.role === 'user'}
                      fallback={
                        <div class="project-msg-row is-assistant">
                          <div class="project-msg-assistant">
                            <MarkdownContent text={msg.text} scopeKey={`${props.project.id}:${msg.id}`} />
                          </div>
                          <div class="project-msg-actions">
                            <button
                              type="button"
                              class="project-msg-action-btn"
                              title={t('common.action.copy')}
                              onClick={() => {
                                void navigator.clipboard?.writeText(msg.text);
                                toast.success(t('common.action.copied'));
                              }}
                            >
                              <Icon name="copy" size="xs" />
                            </button>
                            <button
                              type="button"
                              class="project-msg-action-btn"
                              title={t('desktop.projects.replyMsg')}
                              onClick={() => setReplyQuote(msg.text.slice(0, 140))}
                            >
                              <Icon name="reply" size="xs" />
                            </button>
                            <Show when={idx() === displayedMessages().length - 1}>
                              <button
                                type="button"
                                class="project-msg-action-btn"
                                title={t('desktop.projects.retryMsg')}
                                onClick={() => {
                                  const prevUser = [...displayedMessages()].reverse().find((m) => m.role === 'user');
                                  if (prevUser) void handleSend(prevUser.text);
                                }}
                              >
                                <Icon name="refresh" size="xs" />
                              </button>
                            </Show>
                          </div>
                        </div>
                      }
                    >
                      <div class="project-msg-row is-user">
                        <div class="project-msg-user">{msg.text}</div>
                        <div class="project-msg-actions is-right">
                          <button
                            type="button"
                            class="project-msg-action-btn"
                            title={t('common.action.copy')}
                            onClick={() => {
                              void navigator.clipboard?.writeText(msg.text);
                              toast.success(t('common.action.copied'));
                            }}
                          >
                            <Icon name="copy" size="xs" />
                          </button>
                          <button
                            type="button"
                            class="project-msg-action-btn"
                            title={t('desktop.projects.replyMsg')}
                            onClick={() => setReplyQuote(msg.text.slice(0, 140))}
                          >
                            <Icon name="reply" size="xs" />
                          </button>
                        </div>
                      </div>
                    </Show>
                  )}
                </For>

                {/* Live streaming assistant response + L1 thinking/step rail */}
                <Show when={isStreaming()}>
                  <div class="project-msg-assistant project-streaming-block">
                    <Show when={streamReasoning() || streamStep()}>
                      <div class="project-rollover-rail" style={{ 'margin-bottom': '8px' }}>
                        <button
                          type="button"
                          class="project-properties-toggle"
                          onClick={() => setStepsExpanded((v) => !v)}
                        >
                          <Icon name={stepsExpanded() ? 'down' : 'next'} size="xs" />
                          <span>{streamStep() || t('desktop.projects.thinkingLive')}</span>
                        </button>
                        <Show when={stepsExpanded() && streamReasoning()}>
                          <pre class="project-conv-meta" style={{ 'white-space': 'pre-wrap', margin: '6px 0 0' }}>
                            {streamReasoning()}
                          </pre>
                        </Show>
                      </div>
                    </Show>
                    <Show
                      when={streamText()}
                      fallback={
                        <div class="project-streaming-wait">
                          <span class="project-stream-dot" />
                          <span class="project-conv-meta">{t('desktop.projects.generatingReply')}</span>
                        </div>
                      }
                    >
                      <MarkdownContent
                        text={repairStreamingMarkdown(streamText())}
                        scopeKey={`${props.project.id}:live`}
                      />
                      <span class="project-stream-dot" />
                    </Show>
                  </div>
                </Show>

                {/* Pending L3 Tool Approval Cards */}
                <For each={pendingApprovals()}>
                  {(item) => (
                    <div class="project-consent-card">
                      <div style={{ 'font-weight': 600, 'font-size': '13.5px' }}>
                        {item.title || t('desktop.projects.approvalNeeded')}
                      </div>
                      <Show when={item.summary}>
                        <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                          {item.summary}
                        </div>
                      </Show>
                      <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
                        <button
                          type="button"
                          class="project-ghost-btn"
                          onClick={() => void handleApprovalDecision(item, 'deny')}
                        >
                          {t('desktop.projects.denyAction')}
                        </button>
                        <button
                          type="button"
                          class={['project-neutral-cta', { 'is-danger-cta': highRiskConfirmId() === item.id }]}
                          onClick={() => void handleApprovalDecision(item, 'approve')}
                        >
                          {highRiskConfirmId() === item.id
                            ? `${t('desktop.projects.approveAction')}?`
                            : t('desktop.projects.approveAction')}
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <ProjectStudioLanding
              project={props.project}
              detail={props.detail}
              leadBot={leadBot()}
              actions={props.actions ?? []}
              onTriggerAction={triggerQuickAction}
              onSelectEntry={props.onSelectEntry}
            />
          </Show>
        </div>

        <div class="project-composer-wrap">
          <div class="project-composer-inner">
            <Show when={(props.actions?.length ?? 0) > 0 && props.chatMode === 'full' && !isEmptyStudio()}>
              <div class="project-quick-actions-row">
                <For each={props.actions ?? []}>
                  {(qa) => (
                    <button type="button" class="project-ghost-btn" onClick={() => triggerQuickAction(qa)}>
                      <Icon name={qa.kind === 'capture_modal' ? 'plus' : 'sparkles'} size="xs" />
                      <span>{qa.label}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <Show
              when={
                Boolean(replyQuote()) ||
                attachedRefs().length > 0 ||
                (nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath) ||
                Boolean(activeFocusRelPath())
              }
            >
              <div class="project-composer-collar">
                <Show when={replyQuote()}>
                  {(q) => (
                    <span class="project-collar-chip">
                      <Icon name="reply" size="xs" />
                      <span class="project-tree-name">{q()}</span>
                      <button
                        type="button"
                        class="project-tree-more"
                        style={{ opacity: 1 }}
                        onClick={() => setReplyQuote(undefined)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </span>
                  )}
                </Show>
                <For each={attachedRefs()}>
                  {(ref) => (
                    <span class="project-collar-chip">
                      <Icon name="file" size="xs" />
                      <span>@{ref.label}</span>
                      <button
                        type="button"
                        class="project-tree-more"
                        style={{ opacity: 1 }}
                        onClick={() => setAttachedRefs((prev) => prev.filter((x) => x.relPath !== ref.relPath))}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </span>
                  )}
                </For>
                <Show when={activeFocusRelPath()}>
                  {(rel) => (
                    <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '5px' }}>
                      <Icon name="file" size="xs" />
                      <span>
                        {t('desktop.projects.readingFocus')}: {rel()}
                      </span>
                      <button
                        type="button"
                        class="project-tree-more"
                        style={{ opacity: 1 }}
                        onClick={() => setFocusDismissedFor(rel())}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </span>
                  )}
                </Show>
                <Show when={nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath}>
                  {(_n) => (
                    <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                      <span>{t('desktop.projects.nudgePrefix', { dir: nudge()?.currentFocusDir ?? '' })}</span>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        onClick={() => {
                          setNudgeDismissedFor(nudge()?.newFileRelPath);
                          void createFreshSession();
                        }}
                      >
                        {t('desktop.projects.nudgeNewChat', { dir: nudge()?.newTargetDir ?? '' })}
                      </button>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        onClick={() => setNudgeDismissedFor(nudge()?.newFileRelPath)}
                      >
                        {t('desktop.projects.nudgeStay')}
                      </button>
                    </span>
                  )}
                </Show>
              </div>
            </Show>

            {/* @ File Mention Popover */}
            <Show when={mentionOpen()}>
              <div class="project-mention-popover">
                <div class="project-conv-search" style={{ padding: '4px' }}>
                  <input
                    type="search"
                    value={mentionQuery()}
                    placeholder={t('desktop.projects.mentionSearchPlaceholder')}
                    autofocus
                    onInput={(e) => setMentionQuery(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setMentionOpen(false);
                    }}
                  />
                </div>
                <For each={mentionResults()}>
                  {(file) => (
                    <button
                      type="button"
                      class="project-popover-item"
                      onClick={() => {
                        setMentionOpen(false);
                        setMentionQuery('');
                        setAttachedRefs((prev) =>
                          prev.some((x) => x.relPath === file.relPath)
                            ? prev
                            : [...prev, { relPath: file.relPath, label: file.name }],
                        );
                      }}
                    >
                      <Icon name="file" size="xs" />
                      <span class="project-tree-name">{file.title}</span>
                      <span class="project-conv-meta">{file.relPath}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <div
              class={[
                'project-composer-dock',
                {
                  'is-drop-active': dropActive(),
                  'has-collar': Boolean(
                    replyQuote() ||
                      attachedRefs().length > 0 ||
                      (nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath) ||
                      activeFocusRelPath(),
                  ),
                },
              ]}
            >
              <textarea
                value={draft()}
                placeholder={t('desktop.projects.askPlaceholder', { name: currentName() })}
                onInput={(e) => {
                  const v = e.currentTarget.value;
                  setDraft(v);
                  if (v.endsWith('@')) {
                    setMentionOpen(true);
                    setMentionQuery('');
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              <div class="project-composer-bar">
                <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
                  <button
                    type="button"
                    class="project-ghost-btn"
                    style={{ height: '26px', padding: '0 8px' }}
                    title={t('desktop.projects.mentionFileTrigger')}
                    onClick={() => setMentionOpen((v) => !v)}
                  >
                    @
                  </button>
                  <span class="project-conv-meta">{props.project.name}</span>
                </div>
                <Show
                  when={isStreaming()}
                  fallback={
                    <button
                      type="button"
                      class="project-send-btn"
                      disabled={!draft().trim() || sending()}
                      onClick={() => void handleSend()}
                    >
                      <Icon name="send" size="xs" />
                      <span>{t('desktop.projects.send')}</span>
                    </button>
                  }
                >
                  <button type="button" class="project-send-btn is-stop" onClick={() => void handleStopRun()}>
                    <Icon name="stop" size="xs" />
                    <span>{t('desktop.projects.stopRun')}</span>
                  </button>
                </Show>
              </div>
            </div>
          </div>
        </div>
        <Show when={captureDialog()}>
          {(dlg) => (
            <Modal title={dlg().title} onClose={() => setCaptureDialog(undefined)}>
              <form class="form" onSubmit={(e) => void submitCaptureDialog(e)}>
                <textarea
                  class="project-editor-textarea"
                  style={{ 'min-height': '140px' }}
                  placeholder={t('desktop.projects.capturePlaceholder')}
                  value={dlg().text}
                  onInput={(e) =>
                    setCaptureDialog((cur) => (cur ? { ...cur, text: e.currentTarget.value } : undefined))
                  }
                />
                <div class="project-modal-actions">
                  <Action onClick={() => setCaptureDialog(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
                  <button type="submit" class="project-neutral-cta" disabled={!dlg().text.trim()}>
                    {t('desktop.projects.saveFile')}
                  </button>
                </div>
              </form>
            </Modal>
          )}
        </Show>
      </section>
    </Show>
  );
}
