import { isolateHistory } from '@codemirror/commands';
import { foldEffect, unfoldEffect } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import type { OutlineHeading } from '../project-file-utils';
import { documentSections, moveSection } from './document-sections';

export function ProjectWritingOutline(props: {
  headings: readonly OutlineHeading[];
  editor?: () => EditorView | undefined;
  onJumpHeading: (h: OutlineHeading) => void;
}) {
  const { t } = usePreferences();
  const [folded, setFolded] = createSignal(new Set<number>());
  let drag: { line: number; doc: EditorView['state']['doc'] } | undefined;
  function view() {
    const editor = props.editor?.();
    return editor?.dom.isConnected && !editor.state.readOnly ? editor : undefined;
  }
  function move(line: number, targetLine?: number, delta?: number) {
    const editor = view();
    if (!editor) return;
    const text = editor.state.doc.toString();
    if (delta) {
      const sections = documentSections(text),
        source = sections.find((h) => h.line === line);
      const peers = sections.filter((h) => h.level === source?.level && h.parent === source.parent);
      targetLine = peers[peers.findIndex((h) => h.line === line) + delta]?.line;
    }
    if (!targetLine) return;
    const change = moveSection(text, line, targetLine);
    if (!change) return;
    setFolded(new Set<number>());
    editor.dispatch({
      changes: { from: change.from, to: change.to, insert: change.insert },
      selection: { anchor: change.anchor },
      scrollIntoView: true,
      annotations: isolateHistory.of('full'),
    });
    editor.focus();
  }
  function toggle(h: OutlineHeading) {
    const editor = view();
    const folds = new Set(folded());
    const opening = folds.has(h.line);
    if (opening) folds.delete(h.line);
    else folds.add(h.line);
    if (editor) {
      const doc = editor.state.doc;
      const section = documentSections(doc.toString()).find((s) => s.line === h.line);
      if (!section) return;
      const from = doc.line(h.line).to;
      const to = section.to - (section.to < doc.length ? 1 : 0);
      if (to > from) editor.dispatch({ effects: (opening ? unfoldEffect : foldEffect).of({ from, to }) });
    }
    setFolded(folds);
  }
  function visible() {
    const rows: OutlineHeading[] = [];
    let hidden = 7;
    for (const row of props.headings) {
      if (row.level > hidden) continue;
      hidden = folded().has(row.line) ? row.level : 7;
      rows.push(row);
    }
    return rows;
  }
  return (
    <For each={visible()}>
      {(h) => (
        <div class="project-writing-section" style={{ 'padding-left': (h.level - 1) * 8 + 'px' }}>
          <Show when={props.editor || props.headings.some((row) => row.line > h.line)}>
            <button
              type="button"
              class="icon-button"
              aria-expanded={!folded().has(h.line) ? 'true' : 'false'}
              title={t(folded().has(h.line) ? 'desktop.projects.moduleUnfold' : 'desktop.projects.moduleFold')}
              onClick={() => toggle(h)}
            >
              <Icon name={folded().has(h.line) ? 'next' : 'down'} size="xs" />
            </button>
          </Show>
          <button
            type="button"
            class="project-outline-item"
            draggable={props.editor ? 'true' : 'false'}
            onDragStart={(e) => {
              const editor = view();
              if (!editor) {
                e.preventDefault();
                return;
              }
              drag = { line: h.line, doc: editor.state.doc };
              e.dataTransfer?.setData('application/x-tidehand-heading', String(h.line));
            }}
            onDragEnd={() => {
              drag = undefined;
            }}
            onDragOver={(e) => {
              if (drag) e.preventDefault();
            }}
            onDrop={(e) => {
              if (!drag) return;
              e.preventDefault();
              e.stopPropagation();
              if (drag.doc === view()?.state.doc) move(drag.line, h.line);
              drag = undefined;
            }}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            onKeyDown={(e) => {
              if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                move(h.line, undefined, e.key === 'ArrowUp' ? -1 : 1);
              }
            }}
            onClick={() => props.onJumpHeading(h)}
          >
            {h.text}
          </button>
        </div>
      )}
    </For>
  );
}
