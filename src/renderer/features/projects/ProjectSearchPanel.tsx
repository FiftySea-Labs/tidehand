import { createEffect, createSignal, For, Show } from 'solid-js';
import type { ProjectSearchHit, ProjectSearchKind } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';

function iconForExt(ext: string): IconName {
  const lower = ext.toLowerCase();
  if (lower === '.pdf') return 'filePdf';
  if (lower === '.csv' || lower === '.tsv' || lower === '.xlsx') return 'fileSheet';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'].includes(lower)) return 'image';
  if (['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'].includes(lower)) return 'fileAudio';
  if (['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.json', '.yaml', '.yml'].includes(lower)) return 'fileCode';
  return 'file';
}

export function ProjectSearchPanel(props: {
  projectId: string;
  query: string;
  selectedRelPath?: string;
  onSelectFile: (relPath: string) => void;
}) {
  const { t } = usePreferences();
  const [kind, setKind] = createSignal<ProjectSearchKind>('all');
  const [hits, setHits] = createSignal<ProjectSearchHit[]>([]);
  const [loading, setLoading] = createSignal(false);

  createEffect(
    () => ({ projectId: props.projectId, query: props.query.trim(), kind: kind() }),
    ({ projectId, query, kind: activeKind }) => {
      if (!query) {
        setHits([]);
        setLoading(false);
        return;
      }
      let cancelled = false;
      setLoading(true);
      const timer = setTimeout(() => {
        void invoke<{ hits?: ProjectSearchHit[] }>('projects.search', {
          projectId,
          query,
          kinds: activeKind === 'all' ? undefined : [activeKind],
          limit: 30,
        })
          .then((res) => {
            if (cancelled) return;
            setHits(Array.isArray(res?.hits) ? res.hits : []);
          })
          .catch(() => {
            if (!cancelled) setHits([]);
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
      }, 180);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    },
  );

  return (
    <div class="project-search-panel">
      <div class="project-rail-toolbar">
        <div class="project-filter-pills">
          {(
            [
              ['all', 'desktop.projects.filterAll'],
              ['md', 'desktop.projects.filterMd'],
              ['pdf', 'desktop.projects.filterPdf'],
              ['media', 'desktop.projects.filterMedia'],
              ['sheet', 'desktop.projects.filterSheet'],
              ['code', 'desktop.projects.filterCode'],
            ] as const
          ).map(([val, labelKey]) => (
            <button
              type="button"
              class={['project-filter-pill', { 'is-active': kind() === val }]}
              onClick={() => setKind(val)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div class="project-rail-scroll">
        <Show when={!loading() && hits().length === 0}>
          <p class="sidebar-empty">{t('desktop.projects.searchNoResults')}</p>
        </Show>
        <Show when={hits().length > 0}>
          <div class="project-rail-section-label">
            {t('desktop.projects.searchResultCount', { count: hits().length })}
          </div>
          <For each={hits()}>
            {(hit) => (
              <button
                type="button"
                class={['project-search-hit', { 'is-selected': props.selectedRelPath === hit.relPath }]}
                onClick={() => props.onSelectFile(hit.relPath)}
              >
                <span class="project-search-hit-top">
                  <Icon name={iconForExt(hit.ext)} size="xs" />
                  <span class="project-search-hit-title">{hit.title}</span>
                  <Show when={hit.page}>
                    <span class="project-tree-tag">p.{hit.page}</span>
                  </Show>
                </span>
                <Show when={hit.snippet}>
                  <span class="project-search-hit-snippet">{hit.snippet}</span>
                </Show>
                <span class="project-search-hit-path">{hit.relPath}</span>
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
