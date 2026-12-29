import type {
  SessionHubDensity,
  SessionHubGroupBy,
  SessionHubItemLike,
  SessionHubStatusFilter,
} from '@tidehand/composer-kit';
import { For, Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';

export interface SessionsRowMenuState {
  item: SessionHubItemLike;
  anchor?: HTMLElement;
  x?: number;
  y?: number;
}

export interface SessionsSidebarMenusProps {
  filterMenuOpen: boolean;
  filterAnchorEl?: HTMLButtonElement;
  statusFilter: SessionHubStatusFilter;
  groupBy: SessionHubGroupBy;
  density: SessionHubDensity;
  includeAutomation: boolean;
  onCloseFilterMenu: () => void;
  onSelectStatusFilter: (next: SessionHubStatusFilter) => void;
  onSelectGroupBy: (next: SessionHubGroupBy) => void;
  onToggleDensity: () => void;
  onToggleAutomation: () => void;

  newMenuOpen: boolean;
  newAnchorEl?: HTMLButtonElement;
  activeBots: readonly Bot[];
  activeGroups: readonly GroupChat[];
  onCloseNewMenu: () => void;
  onCreateSession: (target: { kind: 'bot' | 'group'; entityId: string; projectId?: string }) => void;

  rowMenu?: SessionsRowMenuState;
  canWrite: boolean;
  onCloseRowMenu: () => void;
  onTogglePin: (item: SessionHubItemLike) => void;
  onStartRename: (item: SessionHubItemLike) => void;
  onRegenerateTitle: (item: SessionHubItemLike) => void;
  onToggleRead: (item: SessionHubItemLike) => void;
  onArchive: (item: SessionHubItemLike) => void;
  onRestore: (item: SessionHubItemLike) => void;
  onRequestDelete: (item: SessionHubItemLike) => void;
  onNavigate: () => void;

  renameTarget?: { item: SessionHubItemLike; value: string };
  onRenameInput: (value: string) => void;
  onCancelRename: () => void;
  onCommitRename: () => void;

  deleteTarget?: SessionHubItemLike;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}

/**
 * Portal popovers (Filter & display, New session picker, row context menu) and
 * lightweight Rename / Delete modals for `SessionsSidebar`.
 */
export function SessionsSidebarMenus(props: SessionsSidebarMenusProps) {
  const { t } = usePreferences();

  return (
    <>
      <AnchoredMenuPortal
        open={props.filterMenuOpen}
        anchorEl={props.filterAnchorEl}
        align="end"
        maxHeight={480}
        onClose={props.onCloseFilterMenu}
      >
        <div class="sessions-menu-panel" role="menu">
          <div class="sessions-menu-section-label">{t('desktop.sessions.statusLabel')}</div>
          {(
            [
              ['active', 'desktop.sessions.statusActive'],
              ['running', 'desktop.sessions.statusRunning'],
              ['attention', 'desktop.sessions.needsYou'],
              ['archived', 'desktop.sessions.statusArchived'],
              ['all', 'desktop.sessions.statusAll'],
            ] as const
          ).map(([val, labelKey]) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={props.statusFilter === val ? 'true' : 'false'}
              class={['sessions-menu-item', { 'is-selected': props.statusFilter === val }]}
              onClick={() => {
                props.onSelectStatusFilter(val);
                props.onCloseFilterMenu();
              }}
            >
              <span>{t(labelKey)}</span>
              <Show when={props.statusFilter === val}>
                <Icon name="check" size="xs" />
              </Show>
            </button>
          ))}

          <div class="sessions-menu-sep" role="separator" />
          <div class="sessions-menu-section-label">{t('desktop.sessions.groupByLabel')}</div>
          {(
            [
              ['workspace', 'desktop.sessions.groupByWorkspace'],
              ['entity', 'desktop.sessions.groupByEntity'],
              ['timeline', 'desktop.sessions.groupByTimeline'],
            ] as const
          ).map(([val, labelKey]) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={props.groupBy === val ? 'true' : 'false'}
              class={['sessions-menu-item', { 'is-selected': props.groupBy === val }]}
              onClick={() => props.onSelectGroupBy(val)}
            >
              <span>{t(labelKey)}</span>
              <Show when={props.groupBy === val}>
                <Icon name="check" size="xs" />
              </Show>
            </button>
          ))}

          <div class="sessions-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={props.density === 'compact' ? 'true' : 'false'}
            class="sessions-menu-item"
            onClick={props.onToggleDensity}
          >
            <span>{t('desktop.sessions.compactMode')}</span>
            <Show when={props.density === 'compact'}>
              <Icon name="check" size="xs" />
            </Show>
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={props.includeAutomation ? 'true' : 'false'}
            class="sessions-menu-item"
            onClick={props.onToggleAutomation}
          >
            <span>{t('desktop.sessions.showAutomation')}</span>
            <Show when={props.includeAutomation}>
              <Icon name="check" size="xs" />
            </Show>
          </button>
        </div>
      </AnchoredMenuPortal>

      <AnchoredMenuPortal
        open={props.newMenuOpen}
        anchorEl={props.newAnchorEl}
        align="end"
        onClose={props.onCloseNewMenu}
      >
        <div class="sessions-menu-panel sessions-new-picker" role="menu">
          <Show when={props.activeBots.length > 0}>
            <div class="sessions-menu-section-label">{t('desktop.base.bots')}</div>
            <For each={props.activeBots.slice(0, 8)}>
              {(bot) => (
                <button
                  type="button"
                  role="menuitem"
                  class="sessions-menu-item"
                  onClick={() => props.onCreateSession({ kind: 'bot', entityId: bot.id })}
                >
                  <span class="sessions-menu-item-leading">
                    <Icon name="bot" size="xs" />
                    <span>{bot.name}</span>
                  </span>
                </button>
              )}
            </For>
          </Show>
          <Show when={props.activeGroups.length > 0}>
            <div class="sessions-menu-sep" role="separator" />
            <div class="sessions-menu-section-label">{t('desktop.sessions.groupChats')}</div>
            <For each={props.activeGroups.slice(0, 6)}>
              {(gc) => (
                <button
                  type="button"
                  role="menuitem"
                  class="sessions-menu-item"
                  onClick={() => props.onCreateSession({ kind: 'group', entityId: gc.id })}
                >
                  <span class="sessions-menu-item-leading">
                    <Icon name="users" size="xs" />
                    <span>{gc.name}</span>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </div>
      </AnchoredMenuPortal>

      <AnchoredMenuPortal
        open={Boolean(props.rowMenu)}
        anchorEl={props.rowMenu?.anchor}
        anchorPoint={
          props.rowMenu?.anchor
            ? undefined
            : props.rowMenu?.x !== undefined && props.rowMenu?.y !== undefined
              ? { x: props.rowMenu.x, y: props.rowMenu.y }
              : undefined
        }
        align="end"
        onClose={props.onCloseRowMenu}
      >
        <Show when={props.rowMenu?.item}>
          {(item) => {
            const isUnread = () =>
              item().runtimeSummary.unreadDone ||
              item().runtimeSummary.hasUnreadMessage ||
              item().runtimeSummary.state === 'error';
            return (
              <div class="sessions-menu-panel" role="menu">
                <Show when={!item().archived && props.canWrite}>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      props.onTogglePin(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="star" size="xs" />
                      <span>{t(item().pinned ? 'desktop.sessions.unpin' : 'desktop.sessions.pin')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      props.onStartRename(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="edit" size="xs" />
                      <span>{t('desktop.sessions.rename')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      props.onRegenerateTitle(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="sparkles" size="xs" />
                      <span>{t('desktop.sessions.regenerateTitle')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      props.onToggleRead(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="check" size="xs" />
                      <span>{t(isUnread() ? 'desktop.sessions.markRead' : 'desktop.sessions.markUnread')}</span>
                    </span>
                  </button>
                </Show>

                <Show when={item().projectId}>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      const pid = target.projectId!;
                      props.onCloseRowMenu();
                      go(`projects/${encodeURIComponent(pid)}?sessionId=${encodeURIComponent(target.sessionId)}`);
                      props.onNavigate();
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="folder" size="xs" />
                      <span>{t('desktop.sessions.openInProject')}</span>
                    </span>
                  </button>
                </Show>

                <button
                  type="button"
                  role="menuitem"
                  class="sessions-menu-item"
                  onClick={() => {
                    const target = item();
                    props.onCloseRowMenu();
                    go(
                      target.kind === 'bot'
                        ? `bots/${encodeURIComponent(target.entityId)}/${encodeURIComponent(target.sessionId)}`
                        : `groups/${encodeURIComponent(target.entityId)}/${encodeURIComponent(target.sessionId)}`,
                    );
                    props.onNavigate();
                  }}
                >
                  <span class="sessions-menu-item-leading">
                    <Icon name={item().kind === 'bot' ? 'bot' : 'users'} size="xs" />
                    <span>
                      {t(item().kind === 'bot' ? 'desktop.sessions.openInBot' : 'desktop.sessions.openInGroup')}
                    </span>
                  </span>
                </button>

                <Show when={props.canWrite}>
                  <div class="sessions-menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      if (target.archived) props.onRestore(target);
                      else props.onArchive(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name={item().archived ? 'undo' : 'archive'} size="xs" />
                      <span>{t(item().archived ? 'desktop.sessions.restore' : 'desktop.sessions.archive')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="sessions-menu-item is-danger"
                    onClick={() => {
                      const target = item();
                      props.onCloseRowMenu();
                      props.onRequestDelete(target);
                    }}
                  >
                    <span class="sessions-menu-item-leading">
                      <Icon name="trash" size="xs" />
                      <span>{t('desktop.sessions.delete')}</span>
                    </span>
                  </button>
                </Show>
              </div>
            );
          }}
        </Show>
      </AnchoredMenuPortal>

      <Show when={props.renameTarget}>
        {(target) => (
          <div class="sessions-modal-backdrop" role="presentation" onClick={props.onCancelRename}>
            <div
              class="sessions-modal"
              role="dialog"
              aria-modal="true"
              aria-label={t('desktop.sessions.rename')}
              onClick={(event) => event.stopPropagation()}
            >
              <h3 class="sessions-modal-title">{t('desktop.sessions.rename')}</h3>
              <input
                type="text"
                class="sessions-modal-input"
                value={target().value}
                maxlength={120}
                autofocus
                onInput={(event) => props.onRenameInput(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.isComposing) {
                    event.preventDefault();
                    props.onCommitRename();
                  } else if (event.key === 'Escape') {
                    props.onCancelRename();
                  }
                }}
              />
              <div class="sessions-modal-actions">
                <button type="button" class="sessions-btn-secondary" onClick={props.onCancelRename}>
                  {t('desktop.base.cancel')}
                </button>
                <button type="button" class="sessions-btn-primary" onClick={props.onCommitRename}>
                  {t('desktop.base.save')}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>

      <Show when={props.deleteTarget}>
        {(target) => (
          <div class="sessions-modal-backdrop" role="presentation" onClick={props.onCancelDelete}>
            <div
              class="sessions-modal"
              role="dialog"
              aria-modal="true"
              aria-label={t('desktop.sessions.deleteTitle')}
              onClick={(event) => event.stopPropagation()}
            >
              <h3 class="sessions-modal-title">{t('desktop.sessions.deleteTitle')}</h3>
              <p class="sessions-modal-desc">{t('desktop.sessions.deleteConfirm', { title: target().title })}</p>
              <div class="sessions-modal-actions">
                <button type="button" class="sessions-btn-secondary" onClick={props.onCancelDelete}>
                  {t('desktop.base.cancel')}
                </button>
                <button type="button" class="sessions-btn-danger" onClick={props.onConfirmDelete}>
                  {t('desktop.sessions.delete')}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
