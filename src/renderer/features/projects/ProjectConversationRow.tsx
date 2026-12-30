import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import { createSignal, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { toast } from '../../ui/toast';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import type { ProjectConversationSummary } from './live-types';

export function ProjectConversationRow(props: {
  conv: ProjectConversationSummary;
  runtimeState: ConversationRuntimeState;
  current: boolean;
  kbFocused: boolean;
  systemRecord: boolean;
  canWrite: boolean;
  menuOpen: boolean;
  compactTime: string;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onSelect: () => void;
  onStop: () => void;
  onTogglePin: () => void;
  onRename: () => void;
  onToggleRead: () => void;
  onCompact: () => void;
  onExport: (copyOnly?: boolean) => void;
  onSaveToNote: () => void;
  onPromoteToFlow?: () => void;
  onOpenInFullPage: () => void;
  onOpenRefFile?: () => void;
  onViewPrevious?: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}) {
  const { t } = usePreferences();
  let moreBtnRef: HTMLButtonElement | undefined;
  const [contextPoint, setContextPoint] = createSignal<AnchorPoint | undefined>(undefined);

  const isSystem = () => props.systemRecord || Boolean(props.conv.purpose && props.conv.purpose !== 'chat');
  const isUnread = () =>
    Boolean(
      props.conv.runtimeSummary?.unreadDone ||
        props.conv.runtimeSummary?.hasUnreadMessage ||
        props.conv.runtimeSummary?.state === 'error',
    );
  const queuedCount = () => props.conv.runtimeSummary?.queuedCount ?? 0;
  const contextPercent = () => props.conv.runtimeSummary?.contextPercent;
  const hasTopMenuActions = () =>
    props.runtimeState === 'running' || (!isSystem() && !props.conv.archived) || props.conv.kind === 'bot';

  const sourceBadge = () => {
    if (props.conv.purpose === 'schedule') return t('desktop.nav.schedule');
    if (props.conv.purpose === 'call') return t('desktop.bots.delegation');
    if (props.conv.purpose === 'channel') return t('desktop.bots.channel');
    return undefined;
  };

  const primaryRefName = () => {
    const first = props.conv.referencedRelPaths[0];
    if (!first) return undefined;
    const base = first.split('/').pop() ?? first;
    const extra = props.conv.referencedRelPaths.length - 1;
    return extra > 0 ? `${base} +${extra}` : base;
  };

  return (
    <div
      data-session-id={props.conv.sessionId}
      class={[
        'project-conv-row',
        {
          'is-selected': props.current,
          'is-menu-open': props.menuOpen,
          'is-kb-focused': props.kbFocused,
        },
      ]}
      onContextMenu={(e) => {
        e.preventDefault();
        setContextPoint({ x: e.clientX, y: e.clientY });
        if (!props.menuOpen) props.onToggleMenu();
      }}
    >
      <button
        type="button"
        class="project-conv-row-btn"
        aria-current={props.current ? 'true' : undefined}
        onClick={props.onSelect}
        onDblClick={(e) => {
          if (!isSystem() && !props.conv.archived) {
            e.preventDefault();
            props.onRename();
          }
        }}
      >
        <span class="project-conv-row-top">
          <span class="project-conv-title-wrap">
            <Show
              when={props.runtimeState !== 'idle'}
              fallback={
                <Show
                  when={props.conv.purpose === 'schedule'}
                  fallback={
                    <Show when={props.current}>
                      <span class="session-current-dot" aria-hidden="true" />
                    </Show>
                  }
                >
                  <span class="session-row-leading-icon">
                    <Icon name="clock" size="xs" />
                  </span>
                </Show>
              }
            >
              <Show
                when={props.runtimeState === 'draft'}
                fallback={
                  <Show
                    when={props.runtimeState === 'error'}
                    fallback={<span class={`session-state-dot is-${props.runtimeState}`} aria-hidden="true" />}
                  >
                    <span class="session-row-leading-icon is-error" aria-hidden="true">
                      <Icon name="alertCircle" size="xs" />
                    </span>
                  </Show>
                }
              >
                <span class="session-row-leading-icon is-draft">
                  <Icon name="edit" size="xs" />
                </span>
              </Show>
            </Show>

            <span class={['project-conv-title', { 'is-title-naming': props.conv.titleNaming }]}>
              {formatSessionDisplayTitle(
                props.conv.title,
                t('common.session.defaultTitle'),
                props.conv.titleSource,
                props.conv.entityName,
              )}
            </span>

            <Show when={props.runtimeState === 'awaiting'}>
              <span class="session-status-pill is-awaiting">{t('common.session.statusAwaiting')}</span>
            </Show>
            <Show when={props.runtimeState === 'running' && queuedCount() > 0}>
              <span class="session-status-pill is-queue">+{queuedCount()}</span>
            </Show>
            <Show when={sourceBadge()}>{(badge) => <span class="session-fork-badge">{badge()}</span>}</Show>
            <Show when={props.conv.forkedFromSessionId}>
              <span class="session-fork-badge">{t('desktop.bots.fork')}</span>
            </Show>
          </span>
          <span class="project-conv-time">{props.compactTime}</span>
        </span>

        <span class="project-conv-meta">
          <Show when={props.conv.kind === 'group'}>
            <Icon name="users" size="xs" />
          </Show>
          <span class="project-conv-entity">{props.conv.entityName}</span>
          <Show
            when={props.conv.matchedSnippet}
            fallback={
              <Show when={primaryRefName()}>{(refName) => <span class="project-conv-sub">· {refName()}</span>}</Show>
            }
          >
            {(snippet) => <span class="project-conv-sub">· {snippet()}</span>}
          </Show>
        </span>
      </button>

      {/* Hover/focus-only overlay actions — 0px layout shift at rest */}
      <div class="project-conv-row-actions">
        <Show when={props.runtimeState === 'running'}>
          <button
            type="button"
            class="session-row-action-chip is-danger"
            onClick={(e) => {
              e.stopPropagation();
              props.onStop();
            }}
          >
            {t('common.session.actionStop')}
          </button>
        </Show>
        <button
          ref={moreBtnRef}
          type="button"
          class="mini-icon-btn"
          aria-expanded={props.menuOpen ? 'true' : 'false'}
          aria-haspopup="menu"
          title={t('common.action.moreActions')}
          aria-label={t('common.action.moreActions')}
          onClick={(e) => {
            e.stopPropagation();
            setContextPoint(undefined);
            props.onToggleMenu();
          }}
        >
          <Icon name="more" size="sm" />
        </button>
      </div>

      {/* Unified context menu (hover … and right-click) rendered in top-level Portal */}
      <AnchoredMenuPortal
        open={props.menuOpen}
        anchorEl={moreBtnRef}
        anchorPoint={contextPoint()}
        class="session-row-more-menu"
        onClose={() => {
          setContextPoint(undefined);
          props.onCloseMenu();
        }}
      >
        <Show when={props.runtimeState === 'running'}>
          <button type="button" role="menuitem" class="nav-link danger-link" onClick={props.onStop}>
            <Icon name="close" size="sm" />
            <span>{t('common.session.actionStop')}</span>
          </button>
        </Show>

        <Show when={!isSystem() && !props.conv.archived}>
          <button
            type="button"
            role="menuitem"
            class={['nav-link', { 'is-pinned': props.conv.pinned }]}
            onClick={props.onTogglePin}
          >
            <Icon name="pin" size="sm" filled={props.conv.pinned} />
            <span>{props.conv.pinned ? t('common.session.actionUnpin') : t('common.session.actionPin')}</span>
          </button>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onRename}>
            <Icon name="edit" size="sm" />
            <span>{t('common.session.actionRename')}</span>
          </button>
          <Show when={props.canWrite && props.conv.messageCount > 0}>
            <button
              type="button"
              role="menuitem"
              class="nav-link"
              onClick={() => {
                props.onCloseMenu();
                const rpc =
                  props.conv.kind === 'group' ? 'groupChats.sessions.regenerateTitle' : 'conversations.regenerateTitle';
                const payload =
                  props.conv.kind === 'group'
                    ? { groupChatId: props.conv.entityId, groupSessionId: props.conv.sessionId }
                    : { botId: props.conv.entityId, sessionId: props.conv.sessionId };
                void invoke(rpc, payload)
                  .then(() => {
                    refreshHostViews();
                    toast.success(t('common.session.titleRegenerated'));
                  })
                  .catch(() => toast.error(t('common.session.titleRegenerateFailed')));
              }}
            >
              <Icon name="sparkles" size="sm" />
              <span>{t('common.session.actionRegenerateTitle')}</span>
            </button>
          </Show>
          <Show when={isUnread() || props.conv.messageCount > 0}>
            <button type="button" role="menuitem" class="nav-link" onClick={props.onToggleRead}>
              <Icon name={isUnread() ? 'checkCircle' : 'bell'} size="sm" />
              <span>
                {isUnread() ? t('desktop.projects.convActionMarkRead') : t('desktop.projects.convActionMarkUnread')}
              </span>
            </button>
          </Show>
        </Show>

        <Show when={props.conv.kind === 'bot' && !isSystem() && !props.conv.archived && props.conv.messageCount > 0}>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onCompact}>
            <Icon name="layers" size="sm" />
            <span>
              {t('common.session.actionCompact')}
              {typeof contextPercent() === 'number' ? ` (${contextPercent()}%)` : ''}
            </span>
          </button>
        </Show>

        <Show when={props.conv.kind === 'bot'}>
          <button type="button" role="menuitem" class="nav-link" onClick={() => props.onExport()}>
            <Icon name="upload" size="sm" />
            <span>{t('common.session.actionExport')}</span>
          </button>
          <button type="button" role="menuitem" class="nav-link" onClick={() => props.onExport(true)}>
            <Icon name="copy" size="sm" />
            <span>{t('desktop.bots.copyMarkdownTranscript')}</span>
          </button>
          <Show when={props.canWrite && props.conv.messageCount > 0}>
            <button type="button" role="menuitem" class="nav-link" onClick={props.onSaveToNote}>
              <Icon name="fileDoc" size="sm" />
              <span>{t('desktop.projects.convActionSaveToNote')}</span>
            </button>
          </Show>
        </Show>

        <Show when={!isSystem() && !props.conv.archived && props.onPromoteToFlow}>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onPromoteToFlow}>
            <Icon name="checklist" size="sm" />
            <span>{t('common.session.actionSaveFlow')}</span>
          </button>
        </Show>

        <Show when={hasTopMenuActions()}>
          <div class="msg-more-divider" />
        </Show>

        <button type="button" role="menuitem" class="nav-link" onClick={props.onOpenInFullPage}>
          <Icon name="arrowUpRight" size="sm" />
          <span>
            {props.conv.kind === 'bot'
              ? t('desktop.projects.convActionOpenInBot')
              : t('desktop.projects.convActionOpenInGroup')}
          </span>
        </button>

        <Show when={props.onOpenRefFile}>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onOpenRefFile}>
            <Icon name="file" size="sm" />
            <span>{t('desktop.projects.convActionOpenRefFile')}</span>
          </button>
        </Show>

        <Show when={props.onViewPrevious}>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onViewPrevious}>
            <Icon name="history" size="sm" />
            <span>{t('desktop.projects.rolloverViewPrev')}</span>
          </button>
        </Show>

        <div class="msg-more-divider" />

        <Show when={!isSystem() || props.conv.archived}>
          <button type="button" role="menuitem" class="nav-link" onClick={props.onToggleArchive}>
            <Icon name={props.conv.archived ? 'restore' : 'archive'} size="sm" />
            <span>{props.conv.archived ? t('common.session.actionRestore') : t('common.session.actionArchive')}</span>
          </button>
        </Show>

        <button type="button" role="menuitem" class="nav-link danger-link" onClick={props.onDelete}>
          <Icon name="trash" size="sm" />
          <span>{t('common.session.actionDelete')}</span>
        </button>
      </AnchoredMenuPortal>
    </div>
  );
}

export function ProjectDeleteConversationModal(props: {
  conv: ProjectConversationSummary;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const { t } = usePreferences();
  const [deleteError, setDeleteError] = createSignal<unknown>();
  const impact = createHostQuery<{ version: number; messages: number; memoryIds: string[]; scheduleIds: string[] }>(
    'conversations.deletePreview',
    () => (props.conv.kind === 'bot' ? { botId: props.conv.entityId, sessionId: props.conv.sessionId } : undefined),
  );

  return (
    <Modal title={t('desktop.bots.deleteConversation')} onClose={props.onCancel}>
      <Show
        when={props.conv.kind === 'bot'}
        fallback={
          <div class="live-form">
            <p>{t('desktop.bots.permanentlyDeleteThisActionCannot', { name: props.conv.title })}</p>
            <ErrorNotice error={deleteError()} />
            <footer>
              <Action onClick={props.onCancel}>{t('desktop.base.cancel')}</Action>
              <CommandButton
                primary
                suppressInlineError
                onError={setDeleteError}
                action="groupChats.sessions.delete"
                label={t('desktop.bots.deleteConversation')}
                input={() => ({
                  groupChatId: props.conv.entityId,
                  groupSessionId: props.conv.sessionId,
                  confirmed: true,
                  confirmedHighRisk: true,
                })}
                onSuccess={props.onDeleted}
              />
            </footer>
          </div>
        }
      >
        <Loading active={impact.loading()} />
        <ErrorNotice error={impact.error()} onRetry={impact.refresh} />
        <Show when={impact.data()}>
          {(preview) => (
            <div class="live-form">
              <p>{t('desktop.bots.thisPermanentlyDeletesMessagesAnd')}</p>
              <p class="muted">
                {preview().messages} {t('desktop.bots.messages2')} · {preview().memoryIds.length}{' '}
                {t('desktop.base.memory')} · {preview().scheduleIds.length} {t('desktop.base.schedules')}
              </p>
              <ErrorNotice error={deleteError()} />
              <footer>
                <Action onClick={props.onCancel}>{t('desktop.base.cancel')}</Action>
                <CommandButton
                  primary
                  suppressInlineError
                  onError={setDeleteError}
                  action="conversations.delete"
                  label={t('desktop.bots.deleteConversation')}
                  input={() => ({
                    botId: props.conv.entityId,
                    sessionId: props.conv.sessionId,
                    expectedVersion: preview().version,
                    confirmed: true,
                    confirmedHighRisk: true,
                  })}
                  onSuccess={props.onDeleted}
                />
              </footer>
            </div>
          )}
        </Show>
      </Show>
    </Modal>
  );
}
