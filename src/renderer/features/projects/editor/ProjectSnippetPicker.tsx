import { snippet as applySnippet } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { projectSnippet } from '@tidehand/composer-kit';
import { ProjectSnippetLibrary } from './ProjectHostSnippets';
import { For, Show } from 'solid-js';
import type { ProjectDocumentTemplate } from '../../../../shared/projects';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import { warnAboutLiteralSnippet } from './project-markdown-transfer';
import type { DocumentMemory } from '../projectDocumentState';
import { localizedTemplateLabel } from '../project-entry-navigation';
import { renderInlineTemplateBody } from './editorHelpers';

export function ProjectSnippetPicker(props: {
  projectId: string;
  memory?: DocumentMemory;
  editor: () => EditorView | undefined;
  relPath: string;
  readOnly?: boolean;
  documentTemplates?: readonly ProjectDocumentTemplate[];
  position?: number;
  close: () => void;
}) {
  const { t } = usePreferences();
  const templatePickerPos = () => props.position;
  function insertTemplateAtCursor(tpl: ProjectDocumentTemplate) {
    const pos = templatePickerPos();
    props.close();
    const view = props.editor();
    if (!view || props.readOnly) return;
    const title =
      props.relPath
        .split('/')
        .pop()
        ?.replace(/\.(md|markdown)$/i, '') ?? '';
    const body = renderInlineTemplateBody(tpl, new Date(), title);
    if (!body) {
      toast.info(t('desktop.projects.templateOnly'));
      view.focus();
      return;
    }
    const anchor = pos !== undefined ? Math.min(pos, view.state.doc.length) : view.state.selection.main.head;
    view.dispatch({ changes: { from: anchor, to: anchor, insert: body }, selection: { anchor: anchor + body.length } });
    view.focus();
  }

  function snippetText(kind: 'meeting' | 'excerpt') {
    return kind === 'meeting' ? t('desktop.projects.meetingSnippet') : t('desktop.projects.excerptSnippet');
  }

  function insertLocalSnippet(kind: 'meeting' | 'excerpt' | 'saved', text = '') {
    const view = props.editor();
    if (!view || props.readOnly) return;
    const from = Math.min(templatePickerPos() ?? view.state.selection.main.head, view.state.doc.length);
    props.close();
    if (kind === 'saved') {
      view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length } });
      warnAboutLiteralSnippet(t, text, props.relPath);
    } else {
      applySnippet(projectSnippet(snippetText(kind)).template)(view, null, from, from);
    }
    view.focus();
  }

  return (
    <Show when={templatePickerPos() !== undefined && !props.readOnly}>
      <div class="project-ai-selection-bar">
        <button type="button" class="project-ghost-btn" onClick={() => insertLocalSnippet('meeting')}>
          {t('desktop.projects.meetingNotes')}
        </button>
        <button type="button" class="project-ghost-btn" onClick={() => insertLocalSnippet('excerpt')}>
          {t('desktop.projects.researchExcerpt')}
        </button>
        <ProjectSnippetLibrary
          projectId={props.projectId}
          relPath={props.relPath}
          editor={props.editor}
          close={props.close}
        />
        <For each={props.memory?.snippets() ?? []}>
          {(item) => (
            <button
              type="button"
              title={item.slice(0, 160)}
              class="project-ghost-btn"
              onClick={() => insertLocalSnippet('saved', item)}
            >
              {item.trim().slice(0, 22)}
            </button>
          )}
        </For>
        <For each={props.documentTemplates ?? []}>
          {(tpl) => (
            <button
              type="button"
              class="project-ghost-btn"
              disabled={!renderInlineTemplateBody(tpl, new Date(), 'Title')}
              title={
                !renderInlineTemplateBody(tpl, new Date(), 'Title')
                  ? t('desktop.projects.templateOnly')
                  : t('desktop.projects.slashTemplate')
              }
              onClick={() => insertTemplateAtCursor(tpl)}
            >
              <Icon name="sparkles" size="xs" />
              <span>{localizedTemplateLabel(t, tpl)}</span>
            </button>
          )}
        </For>
        <button type="button" class="icon-button" onClick={props.close}>
          <Icon name="close" size="xs" />
        </button>
      </div>
    </Show>
  );
}
