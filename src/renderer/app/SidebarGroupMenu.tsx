import { Show } from 'solid-js';
import type { FlowGroup } from '../features/flows/live-types';
import type { BotGroup } from '../features/groups/live-types';
import { usePreferences } from '../i18n/preferences';
import { AnchoredMenuPortal } from '../ui/AnchoredMenuPortal';
import { Icon } from '../ui/icons';

export type SidebarGroupMenuState =
  | { kind: 'bot_group'; group: BotGroup; anchorEl?: HTMLElement; anchorPoint?: { x: number; y: number } }
  | { kind: 'flow_group'; group: FlowGroup; anchorEl?: HTMLElement; anchorPoint?: { x: number; y: number } };

/**
 * Shared overflow (`…`) and context menu for BOT/GroupChat and Flow sidebar folder headers.
 */
export function SidebarGroupMenu(props: {
  menu: SidebarGroupMenuState | undefined;
  onClose: () => void;
  onRenameGroup?: (group: BotGroup) => void;
  onDeleteGroup?: (group: BotGroup) => void;
  onRenameFlowGroup?: (group: FlowGroup) => void;
  onDeleteFlowGroup?: (group: FlowGroup) => void;
}) {
  const { t } = usePreferences();
  return (
    <Show when={props.menu}>
      {(menu) => (
        <AnchoredMenuPortal
          open
          anchorEl={menu().anchorEl}
          anchorPoint={menu().anchorPoint}
          align="end"
          minWidth={164}
          class="sidebar-context-popover sidebar-group-menu"
          onClose={props.onClose}
        >
          <button
            type="button"
            role="menuitem"
            class="nav-link"
            onClick={() => {
              const current = menu();
              props.onClose();
              if (current.kind === 'flow_group') props.onRenameFlowGroup?.(current.group);
              else props.onRenameGroup?.(current.group);
            }}
          >
            <Icon name="edit" size="sm" />
            <span class="entity-menu-label">
              {menu().kind === 'flow_group' ? t('desktop.nav.renameFlowGroup') : t('desktop.nav.renameGroup')}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="nav-link danger-link"
            onClick={() => {
              const current = menu();
              props.onClose();
              if (current.kind === 'flow_group') props.onDeleteFlowGroup?.(current.group);
              else props.onDeleteGroup?.(current.group);
            }}
          >
            <Icon name="trash" size="sm" />
            <span class="entity-menu-label">{t('desktop.nav.deleteGroup')}</span>
          </button>
        </AnchoredMenuPortal>
      )}
    </Show>
  );
}
