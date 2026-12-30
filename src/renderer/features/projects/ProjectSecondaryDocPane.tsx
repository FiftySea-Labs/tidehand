import type { ProjectFsDeltaEvent } from '../../../shared/projects';
import { createKeyedEffect } from '../../ui/reactivity';
import { Show } from 'solid-js';
import { createProjectFileQuery } from './project-file-query';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection } from './live-types';
import { preprocessProjectReadingMarkdown } from './project-file-utils';

export function ProjectSecondaryDocPane(props: {
  projectId: string;
  selection: ProjectActiveSelection;
  lastFsDelta?: { seq: number; event: ProjectFsDeltaEvent };
  onFocusInMain: (sel: ProjectActiveSelection) => void;
  onClose: () => void;
}) {
  const { t, formatError } = usePreferences();

  const fileQuery = createProjectFileQuery(() => ({ projectId: props.projectId, relPath: props.selection.relPath }));

  createKeyedEffect(
    () => props.lastFsDelta,
    (delta) => {
      const event = delta?.event;
      if (event?.projectId !== props.projectId) return;
      if (event.fullRefresh || event.relPaths.includes(props.selection.relPath)) fileQuery.refresh();
    },
  );

  const isMd = () => {
    const ext = fileQuery.data()?.ext?.toLowerCase() ?? '';
    return ext === '.md' || ext === '.markdown';
  };

  const fileName = () => props.selection.relPath;

  return (
    <aside class="project-secondary-doc-pane" aria-label={props.selection.relPath}>
      <div class="project-file-toolbar">
        <div class="project-file-crumb" title={props.selection.relPath}>
          <Icon name="file" size="sm" />
          <span class="project-file-path">{fileName()}</span>
        </div>
        <div class="project-file-actions">
          <button
            type="button"
            class="project-ghost-btn project-secondary-focus-btn"
            title={t('desktop.projects.openInMainPane')}
            onClick={() => props.onFocusInMain(props.selection)}
          >
            <Icon name="arrowUpRight" size="xs" />
            <span>{t('desktop.projects.openInMainPane')}</span>
          </button>
          <button type="button" class="icon-button" aria-label={t('desktop.base.close')} onClick={props.onClose}>
            <Icon name="close" size="xs" />
          </button>
        </div>
      </div>
      <div class="project-file-body">
        <Show
          when={fileQuery.data()}
          fallback={
            <p class="sidebar-empty">
              {fileQuery.error() ? formatError(fileQuery.error()).message : t('common.state.loading')}
            </p>
          }
        >
          {(f) => (
            <div class="project-doc-measure">
              <Show
                when={isMd()}
                fallback={
                  <Show
                    when={f().content !== undefined}
                    fallback={
                      <Show
                        when={f().mimeType?.startsWith('image/') && f().dataUrl}
                        fallback={<p class="sidebar-empty">{t('desktop.projects.splitPreviewUnavailable')}</p>}
                      >
                        <img src={f().dataUrl} alt={f().name} style={{ 'max-width': '100%' }} />
                      </Show>
                    }
                  >
                    <pre class="project-l2-card">{f().content}</pre>
                  </Show>
                }
              >
                <MarkdownContent
                  text={preprocessProjectReadingMarkdown(f().content ?? '', f().relPath)}
                  scopeKey={`${props.projectId}:secondary:${f().relPath}`}
                />
              </Show>
            </div>
          )}
        </Show>
      </div>
    </aside>
  );
}
