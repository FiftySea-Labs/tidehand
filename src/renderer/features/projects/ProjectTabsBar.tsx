import { createProjectTabMenu } from './ProjectTabMenu';
import type { TabCloseMode } from './useProjectTabs';
import { SelectMenu } from '../../ui/SelectMenu';
import { createEffect, For, Show, onCleanup } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection } from './live-types';

import { tabLabel } from './projectDocumentState';

export function ProjectTabsBar(props: {
  projectId: string;
  closed?: readonly ProjectActiveSelection[];
  tabs: readonly ProjectActiveSelection[];
  active?: ProjectActiveSelection;
  secondary?: ProjectActiveSelection;
  activeDirty?: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onSelectTab: (sel: ProjectActiveSelection) => void;
  onCloseTab: (relPath: string, mode?: TabCloseMode) => void;
  onOpenSecondary: (sel: ProjectActiveSelection) => void;
  onCloseSecondary: () => void;
}) {
  const menu = createProjectTabMenu(props);
  let strip!: HTMLDivElement;
  let openFrame: number | undefined;
  onCleanup(() => cancelAnimationFrame(openFrame ?? 0));
  createEffect(
    () => props.active?.relPath,
    () => {
      const reveal = () => {
        if (strip && !menu.current()) {
          strip.querySelector('[aria-selected=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        }
      };
      const frame = requestAnimationFrame(reveal);
      const resize = new ResizeObserver(reveal);
      if (strip) resize.observe(strip);
      return () => {
        cancelAnimationFrame(frame);
        resize.disconnect();
      };
    },
  );
  const { t } = usePreferences();

  return (
    <Show when={props.tabs.length > 0}>
      <div class="project-tabs-bar" role="tablist">
        <div class="project-tabs-history">
          <button
            type="button"
            class="icon-button"
            disabled={!props.canGoBack}
            title={t('desktop.projects.navBack')}
            onClick={props.onBack}
          >
            <Icon name="back" size="xs" />
          </button>
          <button
            type="button"
            class="icon-button"
            disabled={!props.canGoForward}
            title={t('desktop.projects.navForward')}
            onClick={props.onForward}
          >
            <Icon name="next" size="xs" />
          </button>
        </div>

        <div
          class="project-tabs-strip"
          ref={strip}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
            const before = strip.scrollLeft;
            strip.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
            if (before !== strip.scrollLeft) e.preventDefault();
          }}
        >
          <For each={props.tabs}>
            {(tab) => {
              const isActive = () => props.active?.relPath === tab.relPath && props.active?.kind === tab.kind;
              const isSecondary = () => props.secondary?.relPath === tab.relPath && props.secondary?.kind === tab.kind;
              return (
                <div
                  role="tab"
                  tabindex={isActive() ? 0 : -1}
                  aria-haspopup="menu"
                  aria-expanded={menu.current()?.tab === tab ? 'true' : 'false'}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const anchor = e.currentTarget;
                    const point = { x: e.clientX, y: e.clientY };
                    // Settle the strip's pending scroll before the portal subscribes to scroll dismissal.
                    cancelAnimationFrame(openFrame ?? 0);
                    openFrame = requestAnimationFrame(() => {
                      if (anchor.isConnected && props.tabs.includes(tab)) menu.open(tab, anchor, point);
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || e.isComposing) return;
                    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                      e.preventDefault();
                      menu.open(tab, e.currentTarget);
                      return;
                    }
                    const offset = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
                    if (!offset) return;
                    e.preventDefault();
                    const index = props.tabs.indexOf(tab);
                    props.onSelectTab(props.tabs[(index + offset + props.tabs.length) % props.tabs.length]);
                    requestAnimationFrame(() => strip.querySelector<HTMLElement>('[aria-selected=true]')?.focus());
                  }}
                  aria-selected={isActive() ? 'true' : 'false'}
                  class={['project-doc-tab', { 'is-active': isActive(), 'is-secondary': isSecondary() }]}
                  title={tab.relPath}
                  onClick={(e) => {
                    if (e.altKey && tab.kind === 'file') {
                      props.onOpenSecondary(tab);
                      return;
                    }
                    props.onSelectTab(tab);
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      props.onCloseTab(tab.relPath);
                    }
                  }}
                >
                  <Icon name={tab.kind === 'dir' ? 'folder' : 'file'} size="xs" />
                  <span class="project-doc-tab-label">{tabLabel(tab, props.tabs)}</span>
                  <Show when={isActive() && props.activeDirty}>
                    <span class="project-dirty-dot" />
                  </Show>
                  <button
                    type="button"
                    class="project-doc-tab-close"
                    aria-label={t('desktop.projects.closeTab')}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onCloseTab(tab.relPath);
                    }}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </div>
              );
            }}
          </For>
        </div>

        <div class="project-tabs-right">
          <Show when={props.tabs.length > 1 || props.closed?.length}>
            <SelectMenu
              variant="ghost"
              align="end"
              class="project-tab-picker"
              title={t('desktop.projects.openTabs')}
              ariaLabel={t('desktop.projects.openTabs')}
              value=""
              options={[
                ...props.tabs.map((tab, i) => ({
                  value: String(i),
                  label: tab.relPath || '/',
                  description: t('desktop.projects.openTabs'),
                })),
                ...(props.closed ?? []).map((tab, i) => ({
                  value: String(props.tabs.length + i),
                  label: tab.relPath || '/',
                  description: t('desktop.projects.closedTabs'),
                })),
              ]}
              onChange={(value) => {
                const entry = [...props.tabs, ...(props.closed ?? [])][Number(value)];
                if (entry) props.onSelectTab(entry);
              }}
            />
          </Show>
          <Show
            when={props.secondary}
            fallback={
              <Show
                when={
                  props.active?.kind === 'file' &&
                  props.tabs.some((t) => t.kind === 'file' && t.relPath !== props.active?.relPath)
                }
              >
                <button
                  type="button"
                  class="icon-button"
                  title={t('desktop.projects.splitDocRight')}
                  onClick={() => {
                    const other = props.tabs.find(
                      (item) => item.kind === 'file' && item.relPath !== props.active?.relPath,
                    );
                    if (other) props.onOpenSecondary(other);
                  }}
                >
                  <Icon name="split" size="xs" />
                </button>
              </Show>
            }
          >
            <button
              type="button"
              class="project-ghost-btn"
              title={t('desktop.projects.closeSplitDoc')}
              onClick={props.onCloseSecondary}
            >
              <Icon name="close" size="xs" />
              <span>{t('desktop.projects.closeSplitDoc')}</span>
            </button>
          </Show>
        </div>
      </div>
      <menu.Menu />
    </Show>
  );
}
