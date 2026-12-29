import { For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection } from './live-types';

function tabDisplayName(sel: ProjectActiveSelection): string {
  const seg = sel.relPath.split('/').filter(Boolean).pop() ?? sel.relPath;
  return sel.kind === 'file' ? seg.replace(/\.(md|markdown)$/i, '') : seg || '/';
}

export function ProjectTabsBar(props: {
  tabs: readonly ProjectActiveSelection[];
  active?: ProjectActiveSelection;
  secondary?: ProjectActiveSelection;
  activeDirty?: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onSelectTab: (sel: ProjectActiveSelection) => void;
  onCloseTab: (relPath: string) => void;
  onOpenSecondary: (sel: ProjectActiveSelection) => void;
  onCloseSecondary: () => void;
}) {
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

        <div class="project-tabs-strip">
          <For each={props.tabs}>
            {(tab) => {
              const isActive = () => props.active?.relPath === tab.relPath && props.active?.kind === tab.kind;
              const isSecondary = () => props.secondary?.relPath === tab.relPath && props.secondary?.kind === tab.kind;
              return (
                <div
                  role="tab"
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
                  <span class="project-doc-tab-label">{tabDisplayName(tab)}</span>
                  <Show when={isActive() && props.activeDirty}>
                    <span class="project-dirty-dot" />
                  </Show>
                  <button
                    type="button"
                    class="project-doc-tab-close"
                    aria-label={t('desktop.base.close')}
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
          <Show
            when={props.secondary}
            fallback={
              <Show when={props.active?.kind === 'file' && props.tabs.length > 1}>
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
    </Show>
  );
}
