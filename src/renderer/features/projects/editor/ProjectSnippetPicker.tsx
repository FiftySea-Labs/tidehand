import type { EditorView } from '@codemirror/view';
import { builtinWritingModule } from '@tidehand/composer-kit';
import { fillProjectSnippet, snippetContext } from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import type { ProjectDocumentTemplate } from '../../../../shared/projects';
import { usePreferences } from '../../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../../ui/AnchoredMenuPortal';
import { Icon } from '../../../ui/icons';
import { localizedTemplateLabel } from '../project-entry-navigation';
import type { DocumentMemory } from '../projectDocumentState';
import { renderInlineTemplateBody } from './editorHelpers';
import { ProjectSnippetLibrary } from './ProjectHostSnippets';
import { insertWritingModule } from './snippet-fields';
import type { createWritingSlash } from './writing-slash';

export function ProjectSnippetPicker(props: {
  projectId: string;
  writing: ReturnType<typeof createWritingSlash>;
  memory?: DocumentMemory;
  editor: () => EditorView | undefined;
  relPath: string;
  readOnly?: boolean;
  documentTemplates?: readonly ProjectDocumentTemplate[];
  position?: number;
  anchorEl?: HTMLElement;
  anchorPoint?: AnchorPoint;
  close: () => void;
}) {
  const { t } = usePreferences();
  const [openLibraryFn, setOpenLibraryFn] = createSignal<(() => void) | undefined>();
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
    <>
      <ProjectSnippetLibrary
        memory={props.memory}
        projectId={props.projectId}
        relPath={props.relPath}
        editor={props.editor}
        close={props.close}
        headless={true}
        register={(fn) => setOpenLibraryFn(() => fn)}
      />
      <AnchoredMenuPortal
        open={templatePickerPos() !== undefined && !props.readOnly}
        anchorEl={props.anchorEl}
        anchorPoint={props.anchorPoint}
        align="start"
        minWidth={224}
        class="project-portal-menu project-snippet-popover"
        onClose={props.close}
      >
        <button type="button" class="project-popover-item" onClick={() => insertLocalSnippet('meeting')}>
          <Icon name="file" size="sm" />
          <span>{t('desktop.projects.meetingNotes')}</span>
        </button>
        <button type="button" class="project-popover-item" onClick={() => insertLocalSnippet('excerpt')}>
          <Icon name="file" size="sm" />
          <span>{t('desktop.projects.researchExcerpt')}</span>
        </button>
        <Show when={openLibraryFn()}>
          {(openLib) => (
            <button
              type="button"
              class="project-popover-item"
              onClick={() => {
                props.close();
                openLib()();
              }}
            >
              <Icon name="library" size="sm" />
              <span>{t('desktop.projects.snippetLibrary')}</span>
            </button>
          )}
        </Show>
        <For each={props.memory?.modules() ?? []}>
          {(item) => (
            <button
              type="button"
              title={item.text.slice(0, 160)}
              class="project-popover-item"
              onClick={() => {
                const view = props.editor();
                if (view) {
                  const { from, to } = view.state.selection.main;
                  props.writing.useItem(view, item, from, to, props.close);
                }
              }}
            >
              <Icon name="star" size="sm" />
              <span class="project-tree-name">{item.name.slice(0, 28)}</span>
            </button>
          )}
        </For>
        <Show when={(props.documentTemplates?.length ?? 0) > 0}>
          <div class="project-popover-divider" />
          <For each={props.documentTemplates ?? []}>
            {(tpl) => (
              <button
                type="button"
                class="project-popover-item"
                title={
                  !renderInlineTemplateBody(tpl, new Date(), 'Title')
                    ? t('desktop.projects.templateOnly')
                    : t('desktop.projects.slashTemplate')
                }
                onClick={() => insertTemplateAtCursor(tpl)}
              >
                <Icon name="sparkles" size="sm" />
                <span class="project-tree-name">{localizedTemplateLabel(t, tpl)}</span>
              </button>
            )}
          </For>
        </Show>
      </AnchoredMenuPortal>
    </>
  );
}
