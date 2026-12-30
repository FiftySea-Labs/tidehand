import { ProjectSelectionWorkflows } from './ProjectSelectionWorkflows';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { ProjectSnippetSave } from './ProjectHostSnippets';
import type { DocumentMemory } from '../projectDocumentState';

export function selectionTable(text: string) {
  const trailing = text.endsWith('\n');
  const lines = (trailing ? text.slice(0, -1) : text).split('\n');
  if (lines.length < 2 || !lines[0]?.trim()) return;
  const rows = lines.map((line) => line.split('\t'));
  const width = rows.reduce((n, cells) => Math.max(n, cells.length), 0);
  // Bound the padding introduced by a single unusually wide row.
  if (width * rows.length > 12_000) return;
  const serialize = (cells: string[]) => {
    const columns = Array.from({ length: width }, (_, i) =>
      (cells[i] ?? '').replaceAll('|', (_, offset: number, cell: string) => {
        let pos = offset;
        while (pos > 0 && cell[pos - 1] === '\\') pos--;
        return (offset - pos) % 2 === 0 ? '\\|' : '|';
      }),
    );
    return '| ' + columns.join(' | ') + ' |';
  };
  const result = rows.map(serialize);
  result.splice(1, 0, serialize(Array(width).fill('---')));
  return result.join('\n') + (trailing ? '\n' : '');
}

export function ProjectSelectionActions(props: {
  projectId: string;
  relPath: string;
  editor: () => EditorView | undefined;
  text: string;
  memory: DocumentMemory;
}) {
  const { t } = usePreferences();
  const table = () => {
    const editor = props.editor();
    if (!props.text.includes('\n') || !editor) return;
    const { from, to } = editor.state.selection.main;
    return selectionTable(editor.state.sliceDoc(from, to));
  };
  function convertToTable() {
    const editor = props.editor();
    if (!editor || editor.state.readOnly) return;
    const { from, to } = editor.state.selection.main;
    if (to <= from) return;
    const selected = editor.state.sliceDoc(from, to);
    const table = selectionTable(selected);
    if (!table) return;
    const before = from > editor.state.doc.lineAt(from).from ? '\n' : '';
    const after = !table.endsWith('\n') && to < editor.state.doc.lineAt(to).to ? '\n' : '';
    const insert = before + table + after;
    editor.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: isolateHistory.of('full'),
    });
    editor.focus();
  }
  return (
    <>
      <ProjectSelectionWorkflows editor={props.editor} projectId={props.projectId} relPath={props.relPath} />
      <Show when={table()}>
        <button type="button" class="project-ghost-btn" onClick={convertToTable}>
          {t('desktop.projects.selectionTable')}
        </button>
      </Show>
      <ProjectSnippetSave
        projectId={props.projectId}
        relPath={props.relPath}
        editor={props.editor}
        memory={props.memory}
      />
    </>
  );
}
