import { isolateHistory } from '@codemirror/commands';
import { Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import type { FilledSnippet, SnippetCursor } from '@tidehand/remote-protocol';

type Session = { cursors: SnippetCursor[]; index: number };
const setSession = StateEffect.define<Session | null>();

class Hint extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  eq(other: Hint) {
    return this.label === other.label;
  }
  toDOM() {
    const el = document.createElement('span');
    el.textContent = this.label;
    el.className = 'project-field-hint';
    return el;
  }
}

const fields = StateField.define<Session | null>({
  create: () => null,
  update(session, tx) {
    for (const effect of tx.effects) if (effect.is(setSession)) return effect.value;
    if (!session || tx.isUserEvent('undo') || tx.isUserEvent('redo') || tx.state.readOnly) return null;
    const { index, cursors } = session;
    const active = cursors[index]!;
    let outside = false;
    tx.changes.iterChangedRanges((from, to) => {
      if (from < active.from || to > active.to) outside = true;
    });
    if (outside) return null;
    const next = cursors.map((c, i) => ({
      ...c,
      from: tx.changes.mapPos(c.from, i > index ? 1 : -1),
      to: tx.changes.mapPos(c.to, i < index ? -1 : 1),
    }));
    const range = tx.newSelection.main;
    if (range.from < next[index]!.from || range.to > next[index]!.to) return null;
    return { index, cursors: next };
  },
  provide: (field) =>
    EditorView.decorations.from(field, (session) =>
      session
        ? Decoration.set(
            session.cursors.map(({ from, to, name }, i) =>
              from === to
                ? Decoration.widget({ widget: new Hint(name), side: 1 }).range(from)
                : Decoration.mark({
                    class: i === session.index ? 'project-field-active' : 'project-field-filled',
                  }).range(from, to),
            ),
            true,
          )
        : Decoration.none,
    ),
});

function step(view: EditorView, delta: number) {
  const session = view.state.field(fields);
  if (!session || view.composing) return false;
  const index = session.index + delta;
  const next = session.cursors[index];
  view.dispatch({
    effects: setSession.of(next ? { ...session, index } : null),
    ...(next ? { selection: { anchor: next.from, head: next.to }, scrollIntoView: true } : {}),
  });
  return true;
}
export const writingFieldExtension = [
  fields,
  Prec.highest(
    keymap.of([
      { key: 'Tab', run: (v) => step(v, 1), shift: (v) => step(v, -1) },
      { key: 'Escape', run: (v) => step(v, Infinity) },
    ]),
  ),
];

export function insertWritingModule(view: EditorView, from: number, to: number, part: FilledSnippet) {
  if (view.state.readOnly || part.missing.length) return;
  const insert = view.state.toText(part.text);
  const pos = (offset: number) => from + view.state.toText(part.text.slice(0, offset)).length;
  const cursors = part.cursors.map((c) => ({ ...c, from: pos(c.from), to: pos(c.to) }));
  const first = cursors[0];
  view.dispatch({
    changes: { from, to, insert },
    selection: first ? { anchor: first.from, head: first.to } : { anchor: from + insert.length },
    effects: setSession.of(first ? { index: 0, cursors } : null),
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  });
}
