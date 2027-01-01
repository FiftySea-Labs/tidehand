import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { parser } from '@lezer/markdown';
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { toast } from '../../../ui/toast';
import { computeFrontmatterEndPos } from './livePreviewExtension';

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

const labels = {
  copy: 'common.action.copy',
  up: 'desktop.projects.moduleUp',
  down: 'desktop.projects.moduleDown',
  task: 'desktop.projects.moduleTask',
  quote: 'desktop.projects.moduleQuote',
  heading: 'desktop.projects.moduleHeading',
  table: 'desktop.projects.selectionTable',
} as const;
type Mode = keyof typeof labels;

export function blockEdit(view: EditorView, mode: Mode) {
  const { doc, selection } = view.state;
  const { from, to } = selection.main;
  const first = doc.lineAt(from),
    last = doc.lineAt(Math.max(from, to - 1));
  const start = first.from,
    end = last.to;
  const source = doc.sliceString(start, end);
  let left = start,
    right = end;
  let insert: string | undefined;
  let anchor = start;
  if (mode === 'up') {
    if (first.number === 1) return;
    const prev = doc.line(first.number - 1);
    left = prev.from;
    anchor = left;
    insert = source + '\n' + prev.text;
  } else if (mode === 'down') {
    if (last.number === doc.lines) return;
    const next = doc.line(last.number + 1);
    right = next.to;
    anchor = start + next.length + 1;
    insert = next.text + '\n' + source;
  } else if (mode === 'table') insert = selectionTable(source);
  else if (mode === 'copy') {
    insert = source + '\n' + source;
    anchor = start + source.length + 1;
  } else
    insert = source
      .split('\n')
      .map((line) => {
        if (!line.trim()) return line;
        return line.replace(/^([ \t]*)(.*)$/, (_, indent: string, body: string) => {
          if (mode === 'quote') return indent + '> ' + body;
          if (mode === 'task') return indent + '- [ ] ' + body.replace(/^[-+*]\s+(?:\[[ xX]\]\s+)?/, '');
          return indent + '## ' + body.replace(/^#{1,6}\s+/, '');
        });
      })
      .join('\n');
  if (!insert) return;
  const text = doc.toString();
  let protectedRange = left < computeFrontmatterEndPos(text);
  parser.parse(text).iterate({
    from: left,
    to: right,
    enter(node) {
      if (node.from < right && node.to > left && ['FencedCode', 'CodeBlock'].includes(node.name)) protectedRange = true;
    },
  });
  if (protectedRange) return;
  return {
    changes: { from: left, to: right, insert },
    selection: {
      anchor,
      head: anchor + (mode === 'up' || mode === 'down' || mode === 'copy' ? source.length : insert.length),
    },
    partial: from !== start || (to !== end && to !== end + 1),
  };
}

export function ProjectBlocks(props: {
  editor: () => EditorView | undefined;
  headless?: boolean;
  register?: (openBlocks?: () => void) => void;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  const [mode, setMode] = createSignal<Mode>('quote');
  let snapshot: EditorView['state'] | undefined;
  const triggerOpen = () => {
    snapshot = props.editor()?.state;
    setOpen(true);
  };
  onSettled(() => {
    props.register?.(triggerOpen);
    return () => props.register?.(undefined);
  });
  const plan = createMemo(() => {
    const view = props.editor();
    return open() && view ? blockEdit(view, mode()) : undefined;
  });
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => props.editor()?.focus());
  };
  function apply() {
    const view = props.editor(),
      edit = plan();
    if (
      !edit ||
      !view ||
      view.state.readOnly ||
      view.state.doc !== snapshot?.doc ||
      view.state.selection !== snapshot.selection
    ) {
      toast.info(t('desktop.projects.selectionChanged'));
      close();
      return;
    }
    view.dispatch({
      changes: edit.changes,
      selection: edit.selection,
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
    });
    close();
  }
  return (
    <>
      <Show when={!props.headless}>
        <button type="button" class="project-ghost-btn" onClick={triggerOpen}>
          {t('desktop.projects.moduleBlocks')}
        </button>
      </Show>
      <Show when={open()}>
        <Modal title={t('desktop.projects.moduleBlocks')} onClose={close}>
          <div class="project-writing-form">
            <div class="project-writing-row">
              <For each={Object.keys(labels) as Mode[]}>
                {(key) => (
                  <button
                    type="button"
                    class="project-ghost-btn"
                    aria-pressed={mode() === key ? 'true' : 'false'}
                    onClick={() => setMode(key)}
                  >
                    {t(labels[key])}
                  </button>
                )}
              </For>
            </div>
            <Show when={plan()} fallback={<span role="alert">{t('desktop.projects.moduleProtected')}</span>}>
              {(edit) => (
                <>
                  <Show when={edit().partial}>
                    <span>{t('desktop.projects.moduleLines')}</span>
                  </Show>
                  <div class="project-writing-preview">{edit().changes.insert}</div>
                </>
              )}
            </Show>
            <div class="project-modal-actions">
              <Action onClick={close}>{t('common.action.cancel')}</Action>
              <button type="button" class="project-neutral-cta" disabled={!plan()} onClick={apply}>
                {t(labels[mode()])}
              </button>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
