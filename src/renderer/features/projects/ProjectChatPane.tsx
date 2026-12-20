import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ProjectQuickAction } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import { EmbeddedBotChatPane } from '../bots/EmbeddedBotChatPane';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import { EmbeddedGroupChatPane } from '../groups/EmbeddedGroupChatPane';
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
import { isProjectSessionEmptyForCreation, resolveDefaultProjectSessionId } from './project-conversations';

interface ActiveRunLike {
  id: string;
  status: string;
  request?: {
    target?: { sessionId?: string; groupSessionId?: string };
  };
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
  onCreateFreshSession?: () => void;
  selection: ProjectActiveSelection | undefined;
  actions?: readonly ProjectQuickAction[];
  inboxDir?: string;
  externalInsert?: { nonce: number; text?: string; fileRelPath?: string };
  onOpenTab?: (tab: ProjectTopTab) => void;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
  onFilesMutated?: () => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  pendingPrompt?: { seq: number; prompt: string; sendImmediately?: boolean };
  chatMode: ProjectChatMode;
  onChangeChatMode: (mode: ProjectChatMode) => void;
  splitWidth?: number;
}) {
  const { t } = usePreferences();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const [captureDialog, setCaptureDialog] = createSignal<{ title: string; targetDir: string; text: string }>();
  const [attachedRefs, setAttachedRefs] = createSignal<Array<{ relPath: string; label: string }>>([]);
  const [focusDismissedFor, setFocusDismissedFor] = createSignal<string>();
  const [nudgeDismissedFor, setNudgeDismissedFor] = createSignal<string>();
  const [nudge, setNudge] = createSignal<ProjectCrossTopicNudge>();
  const [rolledOverHint, setRolledOverHint] = createSignal<{ sessionId: string; fromSessionId: string }>();
  const [floatOffset, setFloatOffset] = createSignal({ x: 0, y: 0 });
  const [draggingFloat, setDraggingFloat] = createSignal(false);
  const [dropActive, setDropActive] = createSignal(false);
  let draftSetter: ((value: string) => void) | undefined;
  let promptSender: ((value: string) => void) | undefined;
  let emptyStateChecker: (() => boolean) | undefined;
  let handledPromptSeq = 0;
  let handledInsertNonce = 0;
  let stopDragListeners: (() => void) | undefined;

  onCleanup(() => stopDragListeners?.());

  // Deliver contextual prompts from ProjectPdfReader (Ask Lead BOT / Extract table with AI).
  createEffect(
    () => props.pendingPrompt,
    (req) => {
      if (!req || req.seq <= handledPromptSeq) return;
      handledPromptSeq = req.seq;
      const deliver = () => {
        if (req.sendImmediately && promptSender) {
          promptSender(req.prompt);
        } else {
          draftSetter?.(req.prompt);
        }
      };
      queueMicrotask(deliver);
    },
  );

  // Handle external inserts (editor selection AI actions or "@ Mention in chat").
  createEffect(
    () => props.externalInsert,
    (ins) => {
      if (!ins || ins.nonce <= handledInsertNonce) return;
      handledInsertNonce = ins.nonce;
      if (ins.fileRelPath) {
        const rel = ins.fileRelPath;
        setAttachedRefs((prev) =>
          prev.some((r) => r.relPath === rel) ? prev : [...prev, { relPath: rel, label: rel.split('/').pop() ?? rel }],
        );
      }
      if (ins.text) {
        const text = ins.text;
        queueMicrotask(() => draftSetter?.(text));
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

  const botsById = createMemo(() => new Map(props.bots.map((b) => [b.id, b])));
  const leadBot = createMemo(() => props.bots.find((b) => b.id === props.project.leadBotId));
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
    () => ({ projectId: props.project.id, entityId: props.activeEntity.id, includeArchived: true, limit: 60 }),
    true,
  );

  const effectiveSessionId = createMemo(
    () =>
      props.activeSessionId ??
      resolveDefaultProjectSessionId(projectConversations.data()?.conversations ?? [], props.activeEntity),
  );

  const currentConvMeta = createMemo(() =>
    projectConversations.data()?.conversations?.find((c) => c.sessionId === effectiveSessionId()),
  );

  // Only query active runs when minimized so the minimized pill can show a live streaming indicator.
  const minimizedRunsQuery = createHostQuery<ActiveRunLike[] | { runs?: ActiveRunLike[] }>(
    'runs.list',
    () => (props.chatMode === 'minimized' && effectiveSessionId() ? {} : undefined),
    true,
  );

  const isMinimizedStreaming = createMemo(() => {
    if (props.chatMode !== 'minimized') return false;
    const sid = effectiveSessionId();
    if (!sid) return false;
    const raw = minimizedRunsQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.runs ?? []);
    return list.some(
      (r) =>
        (r.status === 'queued' || r.status === 'running' || r.status === 'waiting_input') &&
        (r.request?.target?.sessionId === sid || r.request?.target?.groupSessionId === sid),
    );
  });

  const rolloverFromSessionId = createMemo(() => {
    const sid = effectiveSessionId();
    if (!sid) return undefined;
    const hint = rolledOverHint();
    if (hint && hint.sessionId === sid) return hint.fromSessionId;
    return currentConvMeta()?.rolloverFromSessionId;
  });

  const showRolloverNotice = createMemo(() => Boolean(rolloverFromSessionId() || currentConvMeta()?.hasHandoffSummary));
  const isEmptyStudio = createMemo(
    () =>
      !props.selection &&
      props.chatMode === 'full' &&
      !showRolloverNotice() &&
      (!effectiveSessionId() || (currentConvMeta()?.messageCount ?? 0) === 0),
  );

  const resolveGroupMembers = (gc: GroupChat) =>
    gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b));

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

  const extraContextRefs = (): StructuredContextRef[] => {
    const map = new Map<string, StructuredContextRef>();
    const focus = activeFocusRelPath();
    if (focus) {
      map.set(focus, { kind: 'file', id: focus, label: focus.split('/').pop() ?? focus });
    }
    for (const ref of attachedRefs()) {
      map.set(ref.relPath, { kind: 'file', id: ref.relPath, label: ref.label });
    }
    return [...map.values()];
  };

  let creatingSession = false;

  async function createFreshSession(): Promise<string | undefined> {
    if (creatingSession) return undefined;
    const currentId = effectiveSessionId();
    const meta = currentConvMeta();
    const isEmpty = emptyStateChecker
      ? emptyStateChecker()
      : !currentId || (meta !== undefined && isProjectSessionEmptyForCreation(meta));
    if (isEmpty) {
      toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return currentId;
    }
    if (props.onCreateFreshSession) {
      props.onCreateFreshSession();
      return undefined;
    }
    creatingSession = true;
    try {
      if (props.activeEntity.kind === 'bot') {
        const res = await invoke<{ id?: string; session?: { id: string } }>('conversations.create', {
          botId: props.activeEntity.id,
          projectId: props.project.id,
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
        projectId: props.project.id,
      });
      const id = res.session?.id ?? res.id;
      if (id) {
        props.onChangeSession(id);
        projectConversations.refresh();
      }
      return id;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return undefined;
    } finally {
      creatingSession = false;
    }
  }

  function handleSessionResolved(
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) {
    if (meta?.rolledOverFromSessionId) {
      setRolledOverHint({ sessionId, fromSessionId: meta.rolledOverFromSessionId });
    }
    if (sessionId !== props.activeSessionId) {
      props.onChangeSession(sessionId);
    }
    setAttachedRefs([]);
    projectConversations.refresh();
  }

  function triggerQuickAction(qa: ProjectQuickAction) {
    if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
      draftSetter?.(qa.promptTemplate);
      return;
    }
    if (qa.kind === 'capture_modal') {
      setCaptureDialog({
        title: qa.label,
        targetDir: qa.targetDir ?? props.inboxDir ?? '',
        text: '',
      });
      return;
    }
    if (qa.kind === 'run_flow') {
      props.onOpenTab?.('flows');
      return;
    }
    if (qa.kind === 'run_automation') {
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

  const filteredBots = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundBots().filter((b) => !q || b.name.toLowerCase().includes(q));
  };
  const filteredGroups = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundGroups().filter((g) => !q || g.name.toLowerCase().includes(q));
  };

  const hasNudge = () => Boolean(nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath);
  const hasCollar = () => Boolean(hasNudge() || activeFocusRelPath() || attachedRefs().length > 0);

  const rolloverNoticeSlot = () => {
    if (showRolloverNotice()) {
      return (
        <div class="project-rollover-rail">
          <span>{t('desktop.projects.rolloverShort')}</span>
          <Show when={rolloverFromSessionId()}>
            {(prevId) => (
              <>
                <span aria-hidden="true">·</span>
                <button type="button" class="project-rollover-link" onClick={() => props.onChangeSession(prevId())}>
                  <span>{t('desktop.projects.rolloverViewPrev')}</span>
                  <Icon name="next" size="xs" />
                </button>
              </>
            )}
          </Show>
        </div>
      );
    }
    if (isEmptyStudio()) {
      return (
        <ProjectStudioLanding
          project={props.project}
          detail={props.detail}
          leadBot={leadBot()}
          actions={props.actions ?? []}
          onTriggerAction={triggerQuickAction}
          onSelectEntry={props.onSelectEntry}
        />
      );
    }
    return undefined;
  };

  const composerCollarSlot = () =>
    hasCollar() ? (
      <div class="project-embedded-collar">
        <For each={attachedRefs()}>
          {(ref) => (
            <span class="project-collar-chip">
              <Icon name="file" size="xs" />
              <span>@{ref.label}</span>
              <button
                type="button"
                class="project-collar-dismiss"
                aria-label={t('desktop.base.close')}
                onClick={() => setAttachedRefs((prev) => prev.filter((x) => x.relPath !== ref.relPath))}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          )}
        </For>
        <Show when={activeFocusRelPath()}>
          {(rel) => (
            <span class="project-collar-item">
              <Icon name="file" size="xs" />
              <span>
                {t('desktop.projects.readingFocus')}: {rel()}
              </span>
              <button
                type="button"
                class="project-collar-dismiss"
                aria-label={t('desktop.base.close')}
                onClick={() => setFocusDismissedFor(rel())}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          )}
        </Show>
        <Show when={hasNudge()}>
          <span class="project-collar-item">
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
        </Show>
      </div>
    ) : undefined;

  const quickActionsSlot = () =>
    (props.actions?.length ?? 0) > 0 && props.chatMode === 'full' && !isEmptyStudio() ? (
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
    ) : undefined;

  return (
    <Show
      when={props.chatMode !== 'minimized'}
      fallback={
        <button
          type="button"
          class={['project-chat-minimized-pill', { 'is-streaming': isMinimizedStreaming() }]}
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
          <Show when={isMinimizedStreaming()} fallback={<Icon name="expand" size="xs" />}>
            <StreamingIndicator />
          </Show>
        </button>
      }
    >
      <section
        class={[
          'project-chat-pane',
          `is-${props.chatMode}`,
          { 'is-dragging': draggingFloat(), 'is-drop-active': dropActive() },
        ]}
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

        <Show
          when={currentBot()}
          fallback={
            <Show when={currentGroup()}>
              {(gc) => (
                <EmbeddedGroupChatPane
                  groupChat={gc()}
                  sessionId={effectiveSessionId()}
                  allBots={props.bots}
                  projectId={props.project.id}
                  compactMode={props.chatMode !== 'full'}
                  registerGlobalJump={false}
                  toastAnchorId={props.chatMode === 'floating' ? '' : 'project-group-composer'}
                  extraContextRefs={extraContextRefs}
                  composerCollarSlot={composerCollarSlot()}
                  quickActionsSlot={quickActionsSlot()}
                  rolloverNoticeSlot={rolloverNoticeSlot()}
                  onSelectSession={(sid) => props.onChangeSession(sid)}
                  onSessionResolved={handleSessionResolved}
                  onOpenPdfCitation={props.onOpenPdfCitation}
                  onRegisterDraftSetter={(setter) => {
                    draftSetter = setter;
                  }}
                  onRegisterEmptyStateCheck={(checker) => {
                    emptyStateChecker = checker;
                  }}
                />
              )}
            </Show>
          }
        >
          {(bot) => (
            <EmbeddedBotChatPane
              bot={bot()}
              botsById={botsById()}
              sessionId={effectiveSessionId()}
              projectId={props.project.id}
              compactMode={props.chatMode !== 'full'}
              registerGlobalJump={false}
              toastAnchorId={props.chatMode === 'floating' ? '' : 'project-bot-composer'}
              extraContextRefs={extraContextRefs}
              composerCollarSlot={composerCollarSlot()}
              quickActionsSlot={quickActionsSlot()}
              rolloverNoticeSlot={rolloverNoticeSlot()}
              onSelectSession={(sid) => props.onChangeSession(sid)}
              onSessionResolved={handleSessionResolved}
              onOpenPdfCitation={props.onOpenPdfCitation}
              onRegisterDraftSetter={(setter) => {
                draftSetter = setter;
              }}
              onRegisterPromptSender={(sender) => {
                promptSender = sender;
              }}
              onRegisterEmptyStateCheck={(checker) => {
                emptyStateChecker = checker;
              }}
            />
          )}
        </Show>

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
