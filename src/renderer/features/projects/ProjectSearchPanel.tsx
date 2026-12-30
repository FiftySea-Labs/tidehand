import { onCleanup, onSettled, createSignal, For, Show } from 'solid-js';
import type { ProjectSearchKind } from '../../../shared/projects';
import { createProjectSearchController, createProjectSearchKeyboard } from './project-search-controller';
import { ProjectSearchModes, ProjectSearchStatus } from './ProjectSearchControls';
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
  composing?: boolean;
  focus?: () => void;
  selectedRelPath?: string;
  onSelectFile: (relPath: string, lineNumber?: number, pdfPage?: number) => void;
  onSelectDirectory: (relPath: string) => void;
  onKeyboard: (handler?: (e: KeyboardEvent) => void) => void;
  scopes?: readonly string[];
}) {
  const { t, formatError } = usePreferences();
  const [kind, setKind] = createSignal<ProjectSearchKind>('all');
  const [mode, setMode] = createSignal<import('../../../shared/projects').ProjectSearchMode>('all');
  const search = createProjectSearchController({
    projectId: () => props.projectId,
    query: () => props.query,
    kind,
    mode,
    composing: () => !!props.composing,
    scopes: () => props.scopes ?? [],
  });
  const hits = () => search.result()?.hits ?? [];
  let resultRef: HTMLDivElement | undefined;
  const keyboard = createProjectSearchKeyboard(
    search.key,
    () => {
      const exact = search.directories().indexOf(props.query.trim().replace(/\/$/, ''));
      return exact < 0 ? 0 : hits().length + exact;
    },
    () => resultRef,
  );
  onSettled(() => props.onKeyboard(keyboard.onKeyDown));
  onCleanup(() => props.onKeyboard(undefined));
  return (
    <div class="project-search-panel">
      <div class="project-rail-toolbar">
        <ProjectSearchModes mode={mode()} onMode={setMode} focus={() => props.focus?.()} />
      </div>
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

      <div class="project-rail-scroll" ref={resultRef}>
        <Show
          when={
            !search.loading() &&
            !search.blocked() &&
            !props.composing &&
            !search.result()?.partial &&
            !['stale', 'building'].includes(search.result()?.indexState ?? '') &&
            !search.directories().length &&
            hits().length === 0
          }
        >
          <p class="sidebar-empty">
            {search.error() ? formatError(search.error()).message : t('desktop.projects.searchNoResults')}
          </p>
        </Show>
        <Show when={hits().length > 0}>
          <div class="project-rail-section-label">
            {t('desktop.projects.searchResultCount', { count: hits().length })}
          </div>
          <For each={hits()}>
            {(hit, i) => (
              <button
                type="button"
                class={[
                  'project-search-hit',
                  { 'is-selected': keyboard.index() === i(), 'is-current': props.selectedRelPath === hit.relPath },
                ]}
                onClick={() => void search.open(hit, props.onSelectFile)}
              >
                <span class="project-search-hit-top">
                  <Icon name={iconForExt(hit.ext)} size="xs" />
                  <span class="project-search-hit-title">{hit.title}</span>
                  <Show when={hit.lineNumber && !hit.page}>
                    <span class="project-tree-tag">L{hit.lineNumber}</span>
                  </Show>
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
        <For each={search.directories()}>
          {(path, i) => (
            <button
              type="button"
              class={['project-search-hit', { 'is-selected': keyboard.index() === hits().length + i() }]}
              onClick={() => props.onSelectDirectory(path)}
            >
              <span class="project-search-hit-top">
                <Icon name="folder" size="sm" />
                {path}
              </span>
            </button>
          )}
        </For>
      </div>
      <ProjectSearchStatus search={search} focus={props.focus} />
    </div>
  );
}
