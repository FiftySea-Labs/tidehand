import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
} from './live-types';
import { resolveProjectConversationState } from './project-conversations';

export function ProjectChatHeaderBar(props: {
  activeEntity: ProjectActiveEntity;
  currentBot?: Bot;
  currentGroup?: GroupChat;
  currentName: string;
  boundBots: readonly Bot[];
  boundGroups: readonly GroupChat[];
  resolveGroupMembers: (gc: GroupChat) => Bot[];
  conversations: readonly ProjectConversationSummary[];
  effectiveSessionId?: string;
  selection?: ProjectActiveSelection;
  hasSecondary?: boolean;
  chatMode: ProjectChatMode;
  onStartFloatingDrag: (e: PointerEvent) => void;
  onChangeEntity: (entity: ProjectActiveEntity) => void;
  onChangeSession: (sessionId: string | undefined) => void;
  onCreateFreshSession: () => void;
  onChangeChatMode: (mode: ProjectChatMode, persistPref?: boolean) => void;
}) {
  const { t } = usePreferences();
  const [entityOpen, setEntityOpen] = createSignal(false);
  const [entityQuery, setEntityQuery] = createSignal('');
  const [sessionOpen, setSessionOpen] = createSignal(false);
  const [sessionQuery, setSessionQuery] = createSignal('');
  let entityBtnRef: HTMLButtonElement | undefined;
  let sessionBtnRef: HTMLButtonElement | undefined;

  const filteredBots = createMemo(() => {
    const q = entityQuery().trim().toLowerCase();
    return props.boundBots.filter((b) => !q || b.name.toLowerCase().includes(q));
  });

  const filteredGroups = createMemo(() => {
    const q = entityQuery().trim().toLowerCase();
    return props.boundGroups.filter((g) => !q || g.name.toLowerCase().includes(q));
  });

  const entityConversations = createMemo(() =>
    props.conversations
      .filter(
        (c) =>
          !c.archived &&
          c.entityId === props.activeEntity.id &&
          c.kind === props.activeEntity.kind &&
          (!c.purpose || c.purpose === 'chat') &&
          (c.messageCount > 0 || c.sessionId === props.effectiveSessionId),
      )
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt),
  );

  const filteredSessions = createMemo(() => {
    const q = sessionQuery().trim().toLowerCase();
    if (!q) return entityConversations();
    return entityConversations().filter(
      (c) => c.title.toLowerCase().includes(q) || c.referencedRelPaths.some((p) => p.toLowerCase().includes(q)),
    );
  });

  const currentConv = createMemo(() => props.conversations.find((c) => c.sessionId === props.effectiveSessionId));

  const currentSessionLabel = createMemo(() => {
    const conv = currentConv();
    if (!conv) return t('common.session.defaultTitle');
    return formatSessionDisplayTitle(conv.title, t('common.session.defaultTitle'), conv.titleSource, conv.entityName);
  });

  return (
    <div class="project-chat-topbar" onPointerDown={props.onStartFloatingDrag}>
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
            when={props.currentBot}
            fallback={
              <Show when={props.currentGroup}>
                {(gc) => <GroupAvatar members={props.resolveGroupMembers(gc())} size="small" />}
              </Show>
            }
          >
            {(bot) => <Avatar bot={bot()} size="sm" />}
          </Show>
        </button>

        <button
          ref={entityBtnRef}
          type="button"
          class="project-entity-switcher-btn"
          aria-expanded={entityOpen() ? 'true' : 'false'}
          aria-haspopup="dialog"
          title={t('desktop.projects.switchEntity')}
          onClick={() => setEntityOpen((v) => !v)}
        >
          <span class="project-tree-name">{props.currentName}</span>
          <Show when={props.boundBots.length + props.boundGroups.length > 1}>
            <Icon name="down" size="xs" />
          </Show>
        </button>

        <span class="project-chat-header-sep" aria-hidden="true">
          /
        </span>

        <button
          ref={sessionBtnRef}
          type="button"
          class={['project-chat-session-pill', { 'is-open': sessionOpen() }]}
          aria-expanded={sessionOpen() ? 'true' : 'false'}
          aria-haspopup="dialog"
          title={t('desktop.projects.switchConversation')}
          onClick={() => setSessionOpen((v) => !v)}
        >
          <span class="project-chat-session-title">{currentSessionLabel()}</span>
          <Icon name="down" size="xs" />
        </button>

        <AnchoredMenuPortal
          open={entityOpen()}
          anchorEl={entityBtnRef}
          align="start"
          minWidth={248}
          role="dialog"
          class="project-portal-menu"
          onClose={() => {
            setEntityOpen(false);
            setEntityQuery('');
          }}
        >
          <Show when={props.boundBots.length + props.boundGroups.length > 3}>
            <div class="project-conv-search" style={{ padding: '4px 4px 6px' }}>
              <input
                type="search"
                value={entityQuery()}
                placeholder={t('desktop.projects.switchEntity')}
                onInput={(e) => setEntityQuery(e.currentTarget.value)}
              />
            </div>
          </Show>
          <For each={filteredBots()}>
            {(bot) => (
              <button
                type="button"
                class={[
                  'project-popover-item',
                  { 'is-selected': props.activeEntity.kind === 'bot' && props.activeEntity.id === bot.id },
                ]}
                onClick={() => {
                  setEntityOpen(false);
                  setEntityQuery('');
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
                  setEntityOpen(false);
                  setEntityQuery('');
                  props.onChangeEntity({ kind: 'group', id: gc.id });
                  props.onChangeSession(undefined);
                }}
              >
                <GroupAvatar members={props.resolveGroupMembers(gc)} size="small" />
                <span class="project-tree-name">{gc.name}</span>
              </button>
            )}
          </For>
        </AnchoredMenuPortal>

        <AnchoredMenuPortal
          open={sessionOpen()}
          anchorEl={sessionBtnRef}
          align="start"
          minWidth={320}
          role="dialog"
          class="project-portal-menu project-chat-session-menu"
          onClose={() => {
            setSessionOpen(false);
            setSessionQuery('');
          }}
        >
          <div class="project-chat-session-menu-head">
            <div class="project-conv-search" style={{ flex: '1 1 0%', 'min-width': 0 }}>
              <input
                type="search"
                value={sessionQuery()}
                placeholder={t('desktop.projects.convSearchPlaceholder')}
                onInput={(e) => setSessionQuery(e.currentTarget.value)}
              />
            </div>
            <button
              type="button"
              class="project-ghost-btn"
              style={{ 'flex-shrink': 0, 'white-space': 'nowrap' }}
              onClick={() => {
                setSessionOpen(false);
                setSessionQuery('');
                props.onCreateFreshSession();
              }}
            >
              <Icon name="squarePen" size="xs" />
              <span>{t('desktop.projects.newConversation')}</span>
            </button>
          </div>
          <div class="project-chat-session-menu-list">
            <Show
              when={filteredSessions().length > 0}
              fallback={<div class="project-tree-empty">{t('desktop.projects.searchNoResults')}</div>}
            >
              <For each={filteredSessions()}>
                {(conv) => {
                  const st = () => resolveProjectConversationState(conv);
                  const active = () => conv.sessionId === props.effectiveSessionId;
                  return (
                    <button
                      type="button"
                      class={['project-popover-item', { 'is-selected': active() }]}
                      onClick={() => {
                        setSessionOpen(false);
                        setSessionQuery('');
                        props.onChangeSession(conv.sessionId);
                      }}
                    >
                      <Show
                        when={st() !== 'idle'}
                        fallback={<Icon name={conv.pinned ? 'pin' : 'chat'} size="xs" filled={conv.pinned} />}
                      >
                        <Show
                          when={st() === 'error'}
                          fallback={<span class={`session-state-dot is-${st()}`} aria-hidden="true" />}
                        >
                          <Icon name="alertCircle" size="xs" />
                        </Show>
                      </Show>
                      <span class="project-tree-name">
                        {formatSessionDisplayTitle(
                          conv.title,
                          t('common.session.defaultTitle'),
                          conv.titleSource,
                          conv.entityName,
                        )}
                      </span>
                      <Show when={active()}>
                        <Icon name="check" size="xs" />
                      </Show>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
        </AnchoredMenuPortal>
      </div>

      <div class="project-file-actions">
        <button
          type="button"
          class="icon-button"
          title={t('desktop.projects.newConversation')}
          aria-label={t('desktop.projects.newConversation')}
          onClick={props.onCreateFreshSession}
        >
          <Icon name="squarePen" size="sm" />
        </button>
        <Show when={props.selection}>
          <Show when={!props.hasSecondary}>
            <button
              type="button"
              class="icon-button"
              title={t(props.chatMode === 'split' ? 'desktop.projects.modeFloating' : 'desktop.projects.modeSplit')}
              onClick={() => props.onChangeChatMode(props.chatMode === 'split' ? 'floating' : 'split', true)}
            >
              <Icon name={props.chatMode === 'split' ? 'layers' : 'split'} size="sm" />
            </button>
          </Show>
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
  );
}
