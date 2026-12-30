import { createEffect, createSignal, For, Show } from 'solid-js';
import { projectWindowRoute } from '../../../shared/project-window';
import { HostFailure, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Icon, type IconName } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection as Entry } from './live-types';
import { requestTree } from './project-directory-shortcuts';
import type { TabCloseMode } from './useProjectTabs';

type Target = { tab: Entry; anchor: HTMLElement; point?: AnchorPoint };

export function createProjectTabMenu(props: {
  projectId: string;
  tabs: readonly Entry[];
  secondary?: Entry;
  onCloseTab: (path: string, mode?: TabCloseMode) => void;
  onOpenSecondary: (entry: Entry) => void;
  onCloseSecondary: () => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const [target, setTarget] = createSignal<Target>();
  const close = () => setTarget(undefined);
  const current = () => {
    const selected = target();
    return selected && props.tabs.includes(selected.tab) ? selected : undefined;
  };

  async function openWindow(tab: Entry) {
    try {
      const host = remote.activeHost()?.hostId ?? 'local';
      await invoke('window.openNew', { route: projectWindowRoute(props.projectId, tab.relPath, host) });
    } catch (error) {
      toast.error(
        error instanceof HostFailure && error.code === 'HOST_CHANGED'
          ? t('desktop.projects.wrongFileHost')
          : formatError(error).message,
      );
    }
  }

  async function copy(tab: Entry) {
    try {
      await navigator.clipboard.writeText(tab.relPath);
      toast.success(t('common.action.copied'));
    } catch (error) {
      toast.error(formatError(error).message);
    }
  }

  function actions(tab: Entry) {
    const path = tab.relPath;
    const items: { icon: IconName; label: string; run: () => void; disabled?: boolean; start?: boolean }[] = [];
    if (tab.kind === 'file') {
      items.push({ icon: 'arrowUpRight', label: t('desktop.projects.openTabWindow'), run: () => void openWindow(tab) });
      items.push(
        props.secondary?.relPath === path
          ? { icon: 'split', label: t('desktop.projects.closeSplitDoc'), run: props.onCloseSecondary }
          : { icon: 'split', label: t('desktop.projects.splitTab'), run: () => props.onOpenSecondary(tab) },
      );
    }
    items.push(
      {
        icon: 'folder',
        label: t('desktop.projects.navReveal'),
        run: () => requestTree({ projectId: props.projectId, action: 'reveal', path }),
      },
      { icon: 'copy', label: t('desktop.projects.copyRelPath'), run: () => void copy(tab) },
      { icon: 'close', label: t('desktop.projects.closeTab'), start: true, run: () => props.onCloseTab(path) },
      {
        icon: 'list',
        label: t('desktop.projects.closeOtherTabs'),
        disabled: props.tabs.length === 1,
        run: () => props.onCloseTab(path, 'others'),
      },
      {
        icon: 'next',
        label: t('desktop.projects.closeRightTabs'),
        disabled: props.tabs.at(-1) === tab,
        run: () => props.onCloseTab(path, 'right'),
      },
      { icon: 'close', label: t('desktop.projects.closeAllTabs'), run: () => props.onCloseTab(path, 'all') },
    );
    return items;
  }

  function Menu() {
    let list: HTMLDivElement | undefined;
    createEffect(current, (selection) => {
      if (!selection) return;
      const frame = requestAnimationFrame(() => list?.querySelector('button')?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(frame);
    });
    return (
      <AnchoredMenuPortal
        open={!!current()}
        anchorEl={current()?.anchor}
        anchorPoint={current()?.point}
        align="start"
        minWidth={220}
        class="project-portal-menu project-tab-menu"
        ariaLabel={t('desktop.projects.tabMenu')}
        onClose={close}
      >
        <Show when={current()}>
          {(selected) => (
            <div
              ref={list}
              onKeyDown={(e) => {
                if (e.key === 'Tab') {
                  close();
                  return;
                }
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
                e.preventDefault();
                e.stopPropagation();
                const options = Array.from(e.currentTarget.querySelectorAll('button:enabled')) as HTMLButtonElement[];
                const index = options.indexOf(document.activeElement as HTMLButtonElement);
                const next =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? options.length - 1
                      : (index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                options[next]?.focus();
              }}
            >
              <For each={actions(selected().tab)}>
                {(item) => (
                  <>
                    <Show when={item.start}>
                      <div class="project-popover-divider" />
                    </Show>
                    <button
                      type="button"
                      class="project-popover-item"
                      role="menuitem"
                      disabled={item.disabled}
                      onClick={() => {
                        if (!current()) return;
                        close();
                        item.run();
                      }}
                    >
                      <Icon name={item.icon} size="sm" />
                      <span>{item.label}</span>
                    </button>
                  </>
                )}
              </For>
            </div>
          )}
        </Show>
      </AnchoredMenuPortal>
    );
  }
  return {
    Menu,
    open: (tab: Entry, anchor: HTMLElement, point?: AnchorPoint) => setTarget({ tab, anchor, point }),
    current,
  };
}
