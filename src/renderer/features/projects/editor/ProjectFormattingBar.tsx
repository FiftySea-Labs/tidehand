import type { ParentProps } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';

export function ProjectFormattingBar(props: ParentProps) {
  const { t } = usePreferences();
  return (
    <div class="project-md-format" role="toolbar" aria-label={t('desktop.projects.editorToolbar')}>
      <div class="project-md-toolbar">{props.children}</div>
    </div>
  );
}
