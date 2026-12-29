import { Show } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection, ProjectFileReadResult } from './live-types';
import { preprocessProjectReadingMarkdown } from './project-file-utils';

export function ProjectSecondaryDocPane(props: {
  projectId: string;
  selection: ProjectActiveSelection;
  onFocusInMain: (sel: ProjectActiveSelection) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();

  const fileQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () => ({ projectId: props.projectId, relPath: props.selection.relPath }),
    true,
  );

  const isMd = () => {
    const ext = fileQuery.data()?.ext?.toLowerCase() ?? '';
    return ext === '.md' || ext === '.markdown';
  };

  const fileName = () => props.selection.relPath.split('/').pop() ?? props.selection.relPath;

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
      <div class="project-file-scroll">
        <Show when={fileQuery.data()} fallback={<p class="sidebar-empty">{t('common.state.loading')}</p>}>
          {(f) => (
            <div class="project-doc-measure">
              <Show when={isMd()} fallback={<pre class="project-l2-card">{f().content ?? ''}</pre>}>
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
