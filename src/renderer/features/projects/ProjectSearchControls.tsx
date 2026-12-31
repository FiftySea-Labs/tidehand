import { SelectMenu } from '../../ui/SelectMenu';
import { For, Show, useContext } from 'solid-js';
import type { ProjectSearchMode } from '../../../shared/projects';
import { usePreferences } from '../../i18n/preferences';
import type { createProjectSearchController } from './project-search-controller';
import { DirectoryContext } from './project-directory-shortcuts';

export function ProjectSearchModes(props: {
  mode: ProjectSearchMode;
  onMode: (mode: ProjectSearchMode) => void;
  focus: () => void;
  disabled?: boolean;
  inRail?: boolean;
}) {
  const { t } = usePreferences();
  const dirs = useContext(DirectoryContext);
  return (
    <div class="project-search-chips">
      <For each={['quick', 'body', 'all'] as const}>
        {(mode) => (
          <button
            type="button"
            disabled={props.disabled}
            class={['project-filter-pill', { 'is-active': mode === props.mode }]}
            aria-pressed={props.mode === mode ? 'true' : 'false'}
            onClick={() => {
              props.onMode(mode);
              props.focus();
            }}
          >
            {t(
              mode === 'quick'
                ? 'desktop.projects.quickOpen'
                : mode === 'body'
                  ? 'desktop.projects.searchBody'
                  : 'desktop.projects.filterAll',
            )}
          </button>
        )}
      </For>
      <Show when={!props.inRail && dirs && (dirs.scoped() || dirs.sets().length) ? dirs : null}>
        {(context) => (
          <>
            <SelectMenu
              variant="ghost"
              class="project-workset-trigger"
              ariaLabel={t('desktop.projects.worksets')}
              disabled={props.disabled}
              value={context().active() ? 'set:' + context().active() : context().scoped() ? 'selected' : 'all'}
              options={[
                { value: 'all', label: t('desktop.projects.worksetExit') },
                ...(!context().active() && context().scoped()
                  ? [
                      {
                        value: 'selected',
                        label: t('desktop.projects.navScopeCount', { count: context().scopes().length }),
                      },
                    ]
                  : []),
                ...context()
                  .sets()
                  .map((set) => ({ value: 'set:' + set, label: set })),
              ]}
              onChange={(name) => {
                if (name.startsWith('set:')) context().activate(name.slice(4));
                else if (name === 'all') context().clear();
                props.focus();
              }}
            />
            <Show when={context().unavailable()}>
              <span role="status" class="project-conv-meta">
                {t('desktop.projects.worksetUnavailable', { count: context().unavailable() })}
              </span>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

export function ProjectSearchStatus(props: {
  search: ReturnType<typeof createProjectSearchController>;
  focus?: () => void;
}) {
  const { t } = usePreferences();
  const state = () => props.search.result()?.indexState;
  const retry = () =>
    props.search.result()?.partial || props.search.error() || state() === 'stale' || state() === 'building';
  return (
    <>
      <Show when={retry()}>
        <div class="project-search-chips" role="status">
          <Show when={!props.search.error()}>
            <span class="project-conv-meta">
              {t(
                state() === 'stale'
                  ? 'desktop.projects.searchChanged'
                  : state() === 'building'
                    ? 'desktop.projects.indexBuilding'
                    : 'desktop.projects.searchPartial',
              )}
            </span>
          </Show>
          <button
            type="button"
            class="project-filter-pill"
            onClick={() => {
              props.search.retry();
              props.focus?.();
            }}
          >
            {t('common.action.retry')}
          </button>
        </div>
      </Show>
      <Show when={props.search.result()?.nextCursor}>
        <button
          type="button"
          class="project-filter-pill"
          onClick={() => {
            props.search.next();
            props.focus?.();
          }}
        >
          {t('desktop.projects.searchNext')}
        </button>
      </Show>
    </>
  );
}
