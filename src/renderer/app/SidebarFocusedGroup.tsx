import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';

/**
 * Container header for a single group focused via the top group filter pill bar.
 * Preserves context-menu and overflow actions plus hover attention-settle protection.
 */
export function SidebarFocusedGroup(props: {
  dataGroupAttr: 'bot' | 'flow';
  groupId: string;
  groupName: string;
  count: number;
  canManage: boolean;
  isMenuOpen: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onContextMenu: (e: MouseEvent) => void;
  onOpenMenuClick: (e: MouseEvent & { currentTarget: HTMLElement }) => void;
  children: JSX.Element;
}) {
  const { t } = usePreferences();

  return (
    <div
      class="sidebar-folder-section is-focused-group"
      data-group-id={props.dataGroupAttr === 'bot' ? props.groupId : undefined}
      data-flow-group-id={props.dataGroupAttr === 'flow' ? props.groupId : undefined}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
    >
      <div
        class={['sidebar-folder-header', { 'is-menu-open': props.isMenuOpen }]}
        onContextMenu={(e) => {
          if (props.canManage) props.onContextMenu(e);
        }}
      >
        <span class="sidebar-folder-toggle is-static">
          <span class="sidebar-folder-name">{props.groupName}</span>
          <span class="sidebar-folder-count">{props.count}</span>
        </span>
        <Show when={props.canManage}>
          <div class="sidebar-folder-actions">
            <button
              type="button"
              class="sidebar-folder-action-btn"
              aria-haspopup="menu"
              aria-expanded={props.isMenuOpen ? 'true' : 'false'}
              aria-label={t('common.action.moreActions')}
              title={t('common.action.moreActions')}
              onClick={props.onOpenMenuClick}
            >
              <Icon name="more" size="sm" />
            </button>
          </div>
        </Show>
      </div>
      {props.children}
    </div>
  );
}
