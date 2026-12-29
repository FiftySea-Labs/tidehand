import { createEffect, createSignal, For, Show } from 'solid-js';
import type {
  ProjectConversationSummary,
  ProjectPropertiesSummary,
  ProjectSearchResult,
} from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';

export function ProjectSearchModal(props: {
  projectId: string;
  initialQuery?: string;
  canWrite?: boolean;
  onCreateNote?: (title: string) => void;
  onOpenFile: (relPath: string, lineNumber?: number) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [query, setQuery] = createSignal(props.initialQuery ?? '');
  const [result, setResult] = createSignal<ProjectSearchResult>();
  const [loading, setLoading] = createSignal(false);
  let inputRef: HTMLInputElement | undefined;

  const propsSummary = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => ({ projectId: props.projectId }),
    false,
  );

  createEffect(
    () => true,
    () => {
      queueMicrotask(() => inputRef?.focus());
    },
  );

  createEffect(
    () => query(),
    (q) => {
      let cancelled = false;
      const timer = setTimeout(() => {
        setLoading(true);
        void invoke<ProjectSearchResult>('projects.search', {
          projectId: props.projectId,
          query: q,
          limit: 30,
        })
          .then((res) => {
            if (!cancelled) setResult(res);
          })
          .catch(() => {
            if (!cancelled) setResult(undefined);
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
      }, 120);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    },
  );

  function appendToken(token: string) {
    const cur = query().trim();
    if (cur.includes(token)) return;
    setQuery(cur ? `${cur} ${token}` : token);
    inputRef?.focus();
  }

  const creatableTitle = () => {
    const raw = query().trim();
    if (!props.canWrite || !props.onCreateNote || !raw || raw.startsWith('#') || raw.includes(':')) return '';
    const hasExact = (result()?.files ?? []).some((f) => {
      const stem = f.name.replace(/\.(md|markdown)$/i, '').toLowerCase();
      return stem === raw.toLowerCase() || f.title.toLowerCase() === raw.toLowerCase();
    });
    return hasExact ? '' : raw;
  };

  return (
    <Modal title={t('desktop.projects.searchProjectTitle')} class="project-quick-dialog" onClose={props.onClose}>
      <div class="project-search-modal-body">
        <div class="project-search-input-row">
          <Icon name="search" size="sm" />
          <input
            ref={inputRef}
            type="search"
            value={query()}
            placeholder={t('desktop.projects.searchProjectPlaceholder')}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                const firstFile = result()?.files?.[0];
                if (firstFile) {
                  e.preventDefault();
                  props.onClose();
                  props.onOpenFile(firstFile.relPath, firstFile.lineNumber);
                } else if (creatableTitle()) {
                  e.preventDefault();
                  const title = creatableTitle();
                  props.onClose();
                  props.onCreateNote?.(title);
                }
              }
            }}
          />
          <Show when={loading()}>
            <span class="project-conv-meta">{t('desktop.projects.searching')}</span>
          </Show>
        </div>

        <div class="project-search-chips">
          <button type="button" class="project-filter-pill" onClick={() => appendToken('ext:md')}>
            ext:md
          </button>
          <button type="button" class="project-filter-pill" onClick={() => appendToken('ext:pdf')}>
            ext:pdf
          </button>
          <button type="button" class="project-filter-pill" onClick={() => appendToken('ext:csv')}>
            ext:csv
          </button>
          <For each={(propsSummary.data()?.tags ?? []).slice(0, 8)}>
            {(item) => (
              <button type="button" class="project-filter-pill" onClick={() => appendToken(`tag:${item.tag}`)}>
                #{item.tag} ({item.count})
              </button>
            )}
          </For>
        </div>

        <div class="project-search-results">
          <Show
            when={(result()?.files.length ?? 0) > 0 || (result()?.conversations.length ?? 0) > 0}
            fallback={
              <p class="sidebar-empty">
                {query().trim() ? t('desktop.projects.searchNoResults') : t('desktop.projects.searchHint')}
              </p>
            }
          >
            <Show when={(result()?.files.length ?? 0) > 0}>
              <div class="project-rail-section-label">
                {t('desktop.projects.searchFilesHeading', { count: result()?.files.length ?? 0 })}
              </div>
              <For each={result()?.files ?? []}>
                {(hit) => (
                  <button
                    type="button"
                    class="project-search-hit"
                    onClick={() => {
                      props.onClose();
                      props.onOpenFile(hit.relPath, hit.lineNumber);
                    }}
                  >
                    <div class="project-search-hit-top">
                      <Icon
                        name={hit.ext === '.pdf' ? 'filePdf' : hit.ext === '.csv' ? 'fileSheet' : 'file'}
                        size="sm"
                      />
                      <span class="project-search-hit-title">{hit.title}</span>
                      <span class="project-conv-meta">{hit.relPath}</span>
                      <Show when={hit.lineNumber}>
                        <span class="project-tree-tag">L{hit.lineNumber}</span>
                      </Show>
                    </div>
                    <Show when={hit.snippet}>
                      <div class="project-search-hit-snippet">{hit.snippet}</div>
                    </Show>
                  </button>
                )}
              </For>
            </Show>

            <Show when={(result()?.conversations.length ?? 0) > 0}>
              <div class="project-rail-section-label" style={{ 'margin-top': '10px' }}>
                {t('desktop.projects.searchConvsHeading', { count: result()?.conversations.length ?? 0 })}
              </div>
              <For each={result()?.conversations ?? []}>
                {(conv) => (
                  <button
                    type="button"
                    class="project-search-hit"
                    onClick={() => {
                      props.onClose();
                      props.onOpenConversation(conv);
                    }}
                  >
                    <div class="project-search-hit-top">
                      <Icon name="chat" size="sm" />
                      <span class="project-search-hit-title">{conv.title}</span>
                      <span class="project-conv-meta">{conv.entityName}</span>
                    </div>
                  </button>
                )}
              </For>
            </Show>
          </Show>
          <Show when={creatableTitle()}>
            {(title) => (
              <div class="project-search-create-row">
                <button
                  type="button"
                  class="project-search-hit"
                  onClick={() => {
                    props.onClose();
                    props.onCreateNote?.(title());
                  }}
                >
                  <div class="project-search-hit-top">
                    <Icon name="plus" size="sm" />
                    <span class="project-search-hit-title">
                      {t('desktop.projects.searchCreateNote', { title: title() })}
                    </span>
                  </div>
                </button>
              </div>
            )}
          </Show>
        </div>
      </div>
    </Modal>
  );
}
