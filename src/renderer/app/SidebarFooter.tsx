import { For, Show } from 'solid-js';
import { SidebarUpdateBadge } from '../features/updates/SidebarUpdateBadge';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { href, operationsItems, type EntityKind } from './navigation';

const workspaceMenuOperations = operationsItems.filter((item) => item.key !== 'inbox');

/**
 * Slim single-row bare-at-rest sidebar utility footer.
 * Places Workspace secondary views on the left (without duplicating the top-bar
 * Inbox entry or badge) and Settings quietly on the right.
 */
export function SidebarFooter(props: {
  page: string;
  kind: EntityKind;
  desktop: boolean;
  examples: boolean;
  onNewWindow?: () => void;
  onToggleExamples: () => void;
  onNavigate: () => void;
}) {
  const { t } = usePreferences();

  let menu!: HTMLDivElement;

  function navigate() {
    menu?.hidePopover?.();
    props.onNavigate();
  }

  return (
    <div class="sidebar-footer">
      <button class="sidebar-menu-trigger" type="button" popovertarget="workspace-actions">
        <Icon name="layers" size="sm" />
        <span>{t('desktop.base.workspaceMenu')}</span>
        <Icon name="down" size="xs" />
      </button>
      <div ref={menu} class="action-popover workspace-menu" id="workspace-actions" popover="auto">
        <For each={workspaceMenuOperations}>
          {(item) => (
            <a
              class="nav-link"
              href={href(item.key)}
              aria-current={props.page === item.key ? 'page' : undefined}
              onClick={navigate}
            >
              <Icon name={item.icon} size="sm" />
              <span>{t(`desktop.base.${item.key}`)}</span>
            </a>
          )}
        </For>
        <a class="nav-link" href={href(props.kind)} onClick={navigate}>
          <Icon name={props.kind === 'projects' ? 'folder' : props.kind === 'bots' ? 'chat' : 'checklist'} size="sm" />
          <span>
            {t(
              props.kind === 'projects'
                ? 'desktop.base.allProjects'
                : props.kind === 'bots'
                  ? 'desktop.base.allBots'
                  : 'desktop.base.allFlows',
            )}
          </span>
        </a>
        <Show when={props.desktop && props.onNewWindow}>
          <button
            class="nav-link"
            type="button"
            onClick={() => {
              menu?.hidePopover?.();
              props.onNewWindow?.();
            }}
          >
            <Icon name="split" size="sm" />
            <span>{t('desktop.nav.newWindow')}</span>
          </button>
        </Show>
        <Show when={!props.desktop}>
          <button
            class="nav-link"
            type="button"
            onClick={() => {
              menu?.hidePopover?.();
              props.onToggleExamples();
            }}
          >
            <span class="icon icon--sm">
              <span class={['indicator', { 'indicator-on': props.examples }]} />
            </span>
            <span>{t(props.examples ? 'desktop.base.hideExamples' : 'desktop.base.showExamples')}</span>
          </button>
        </Show>
      </div>
      <div class="sidebar-footer-right">
        <SidebarUpdateBadge desktop={props.desktop} />
        <a
          class="icon-button sidebar-settings-btn"
          href={href('settings/overview')}
          aria-label={t('desktop.base.settings')}
          title={t('desktop.base.settings')}
          aria-current={props.page === 'settings' ? 'page' : undefined}
          onClick={props.onNavigate}
        >
          <Icon name="settings" size="md" />
        </a>
      </div>
    </div>
  );
}
