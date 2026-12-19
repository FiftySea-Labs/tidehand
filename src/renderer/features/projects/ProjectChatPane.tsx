import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostScopes } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import type { Bot, ConversationMessage, ConversationPage } from '../bots/live-types';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type { ProjectQuickAction } from '../../../shared/projects';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectRecord,
  ProjectTopTab,
} from './live-types';

export function ProjectChatPane(props: {
  project: ProjectRecord;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  activeEntity: ProjectActiveEntity;
  onChangeEntity: (entity: ProjectActiveEntity) => void;
  activeSessionId?: string;
  onChangeSession: (sessionId: string | undefined) => void;
  selection: ProjectActiveSelection | undefined;
  actions?: readonly ProjectQuickAction[];
  inboxDir?: string;
  onOpenTab?: (tab: ProjectTopTab) => void;
  onFilesMutated?: () => void;
  chatMode: ProjectChatMode;
  onChangeChatMode: (mode: ProjectChatMode) => void;
}) {
  const { t } = usePreferences();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const [draft, setDraft] = createSignal('');
  const [sending, setSending] = createSignal(false);
  const [focusDismissedFor, setFocusDismissedFor] = createSignal<string>();
  const [nudgeDismissedFor, setNudgeDismissedFor] = createSignal<string>();
  const [nudge, setNudge] = createSignal<ProjectCrossTopicNudge>();
  const [floatOffset, setFloatOffset] = createSignal({ x: 0, y: 0 });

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
    items?: Array<{ id: string; role?: string; text?: string; botId?: string }>;
  }>(
    'groupChats.messages.page',
    () =>
      props.activeEntity.kind === 'group' && effectiveSessionId()
        ? { groupChatId: props.activeEntity.id, groupSessionId: effectiveSessionId(), limit: 50 }
        : undefined,
    true,
  );

  const displayedMessages = createMemo<Array<{ id: string; role: string; text: string }>>(() => {
    if (props.activeEntity.kind === 'bot') {
      const items = (botMessages.data()?.items ?? []) as ConversationMessage[];
      return items.map((m) => ({ id: m.id, role: m.role, text: m.text ?? '' }));
    }
    return (groupMessages.data()?.items ?? []).map((m) => ({
      id: m.id,
      role: m.role ?? (m.botId ? 'assistant' : 'user'),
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
      void invoke<ProjectCrossTopicNudge>('projects.conversations.evaluateNudge', {
        sessionReferencedRelPaths: conv.referencedRelPaths,
        turnCount: Math.floor(conv.messageCount / 2),
        openedFileRelPath: sel.relPath,
      })
        .then((res) => setNudge(res.shouldNudge ? res : undefined))
        .catch(() => setNudge(undefined));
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

  async function handleSend() {
    const raw = draft().trim();
    if (!raw || sending()) return;
    setSending(true);
    try {
      const sid = effectiveSessionId() ?? (await createFreshSession());
      const focus = activeFocusRelPath();
      const messageText = focus ? `[Reading: ${focus}]\n${raw}` : raw;
      if (props.activeEntity.kind === 'bot') {
        await invoke('conversations.send', {
          botId: props.activeEntity.id,
          sessionId: sid,
          text: messageText,
        });
        refreshHostScopes(['messages', 'bot_sessions', 'runs']);
        botMessages.refresh();
      } else {
        await invoke('groupChats.send', {
          groupChatId: props.activeEntity.id,
          groupSessionId: sid,
          text: messageText,
        });
        refreshHostScopes(['group_messages', 'group_sessions', 'runs']);
        groupMessages.refresh();
      }
      setDraft('');
      projectConversations.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function triggerQuickAction(action: ProjectQuickAction) {
    if (action.kind === 'prompt_bot' && action.promptTemplate) {
      setDraft(action.promptTemplate);
      return;
    }
    if (action.kind === 'capture_modal') {
      const text = window.prompt(action.label, '')?.trim();
      if (!text) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
      try {
        await invoke('projects.files.createEntry', {
          projectId: props.project.id,
          parentRelDir: action.targetDir ?? props.inboxDir ?? '00-Inbox',
          name: `capture-${stamp}.md`,
          kind: 'md',
          initialContent: `# Capture ${stamp}\n\n${text}\n`,
        });
        props.onFilesMutated?.();
        toast.success(t('desktop.projects.saved'));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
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

  function startFloatingDrag(e: PointerEvent) {
    if (props.chatMode !== 'floating' || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const base = floatOffset();
    const onMove = (ev: PointerEvent) => {
      setFloatOffset({
        x: Math.min(0, Math.max(-520, base.x + (ev.clientX - startX))),
        y: Math.min(0, Math.max(-360, base.y + (ev.clientY - startY))),
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  if (props.chatMode === 'minimized') {
    return (
      <button type="button" class="project-chat-minimized-pill" onClick={() => props.onChangeChatMode('floating')}>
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
        <Icon name="expand" size="xs" />
      </button>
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

  return (
    <section
      class={['project-chat-pane', `is-${props.chatMode}`]}
      style={
        props.chatMode === 'floating'
          ? { transform: `translate(${floatOffset().x}px, ${floatOffset().y}px)` }
          : undefined
      }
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

          {/* Anchored Popover directly beneath BOT/Group switcher matching sidebar roster */}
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
              onClick={() => props.onChangeChatMode('minimized')}
            >
              <Icon name="close" size="sm" />
            </button>
          </Show>
        </div>
      </div>

      <div class="project-chat-stream">
        <div class="project-chat-measure">
          <Show when={currentConvMeta()?.hasHandoffSummary}>
            <div class="project-rollover-rail">{t('desktop.projects.rolloverNotice')}</div>
          </Show>
          <For each={displayedMessages()}>
            {(msg) => (
              <Show
                when={msg.role === 'user'}
                fallback={
                  <div class="project-msg-assistant">
                    <MarkdownContent text={msg.text} scopeKey={`${props.project.id}:${msg.id}`} />
                  </div>
                }
              >
                <div class="project-msg-user">{msg.text}</div>
              </Show>
            )}
          </For>
        </div>
      </div>

      <div class="project-composer-wrap">
        <div class="project-composer-inner">
          <Show when={(props.actions?.length ?? 0) > 0 && props.chatMode === 'full'}>
            <div class="project-quick-actions-row">
              <For each={props.actions ?? []}>
                {(qa) => (
                  <button type="button" class="project-ghost-btn" onClick={() => void triggerQuickAction(qa)}>
                    <Icon name={qa.kind === 'capture_modal' ? 'plus' : 'sparkles'} size="xs" />
                    <span>{qa.label}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <Show
            when={(nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath) || activeFocusRelPath()}
          >
            <div class="project-composer-collar">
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

          <div
            class={[
              'project-composer-dock',
              {
                'has-collar': Boolean(
                  (nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath) || activeFocusRelPath(),
                ),
              },
            ]}
          >
            <textarea
              value={draft()}
              placeholder={t('desktop.projects.askPlaceholder', { name: currentName() })}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div class="project-composer-bar">
              <span class="project-conv-meta">{props.project.name}</span>
              <button
                type="button"
                class="project-send-btn"
                disabled={!draft().trim() || sending()}
                onClick={() => void handleSend()}
              >
                <Icon name="send" size="xs" />
                <span>{t('desktop.projects.send')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
