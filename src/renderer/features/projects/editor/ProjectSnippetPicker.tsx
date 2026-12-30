import type { createWritingSlash } from './writing-slash';
import { fillProjectSnippet, snippetContext } from '@tidehand/remote-protocol';
import { insertWritingModule } from './snippet-fields';
import type { EditorView } from '@codemirror/view';
import { builtinWritingModule } from '@tidehand/composer-kit';
import { ProjectSnippetLibrary } from './ProjectHostSnippets';
import { For, Show } from 'solid-js';
import type { ProjectDocumentTemplate } from '../../../../shared/projects';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';

import type { DocumentMemory } from '../projectDocumentState';
import { localizedTemplateLabel } from '../project-entry-navigation';
import { renderInlineTemplateBody } from './editorHelpers';

export function ProjectSnippetPicker(props: {
  projectId: string;
  writing: ReturnType<typeof createWritingSlash>;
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
      props.writing.createDocument(tpl);
      return;
    }
    const range = view.state.selection.main;
    const anchor = pos !== undefined ? Math.min(pos, view.state.doc.length) : range.head;
    insertWritingModule(view, range.empty ? anchor : range.from, range.empty ? anchor : range.to, {
      text: body,
      cursors: [],
      missing: [],
    });
    view.focus();
  }

  function snippetText(kind: 'meeting' | 'excerpt') {
    return kind === 'meeting' ? t('desktop.projects.meetingSnippet') : t('desktop.projects.excerptSnippet');
  }

  function insertLocalSnippet(kind: 'meeting' | 'excerpt') {
    const view = props.editor();
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    props.close();
    const item = builtinWritingModule(snippetText(kind), view.state.sliceDoc(0, from));
    insertWritingModule(view, from, to, fillProjectSnippet(item, snippetContext(props.relPath))!);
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
          memory={props.memory}
          projectId={props.projectId}
          relPath={props.relPath}
          editor={props.editor}
          close={props.close}
        />
        <For each={props.memory?.modules() ?? []}>
          {(item) => (
            <button
              type="button"
              title={item.text.slice(0, 160)}
              class="project-ghost-btn"
              onClick={() => {
                const view = props.editor();
                if (view) {
                  const { from, to } = view.state.selection.main;
                  props.writing.useItem(view, item, from, to, props.close);
                }
              }}
            >
              {item.name.slice(0, 22)}
            </button>
          )}
        </For>
        <For each={props.documentTemplates ?? []}>
          {(tpl) => (
            <button
              type="button"
              class="project-ghost-btn"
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
