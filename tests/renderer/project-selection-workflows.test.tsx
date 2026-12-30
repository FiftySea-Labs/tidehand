import { markdown } from '@codemirror/lang-markdown';
import { history, undo } from '@codemirror/commands';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSelectionScope,
  ProjectSelectionWorkflows,
} from '../../src/renderer/features/projects/editor/ProjectSelectionWorkflows';
import {
  canLinkSelection,
  captureSelection,
  dailySelectionTarget,
} from '../../src/renderer/features/projects/editor/project-selection-target';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const doc = 'First\nNext line';
function source(readOnly = false) {
  let state = EditorState.create({
    doc,
    selection: { anchor: 0, head: 6 },
    extensions: [history(), EditorState.readOnly.of(readOnly)],
  });
  return {
    get state() {
      return state;
    },
    dispatch: (tx: TransactionSpec) => {
      state = state.update(tx).state;
    },
    focus: vi.fn(),
  } as unknown as EditorView;
}

describe('Project selection workflows', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });
  function mount(create: () => unknown, legacy = false) {
    const editor = source();
    const open = vi.fn();
    const refresh = vi.fn();
    const append = vi.fn(({ relPath }: Record<string, unknown> = {}) => ({ relPath }));
    view = renderWithProviders(
      () => (
        <ProjectSelectionScope
          value={{
            project: { id: 'a' },
            selection: { kind: 'file', relPath: 'Area/Notes.md' },
            dailyJournalEnabled: true,
            canWrite: true,
            canManage: true,
            onFileMutated: refresh,
            onSelectEntry: open,
            obsidianDailyNotesPathTemplate: 'Daily/{{date}}.md',
          }}
        >
          <ProjectSelectionWorkflows projectId="a" relPath="Area/Notes.md" editor={() => editor} />
        </ProjectSelectionScope>
      ),
      {
        handlers: {
          'projects.files.createEntry': create,
          'projects.files.append': append,
          'projects.files.listDir': () => ({ entries: [] }),
        },
        remoteHost: legacy
          ? { ...createPreviewRemoteClientsState('multi').hosts[0]!, capabilities: ['projects-v10'] }
          : undefined,
      },
    );
    const root = view.container;
    Object.defineProperty(editor, 'dom', { value: root });
    const click = async (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      await flushUi();
    };
    return { editor, root, click, append, refresh, open };
  }
  it('retains the source by default and writes the exact selection with a single create', async () => {
    const create = vi.fn(() => ({ relPath: 'Area/First.md' }));
    const { click, editor, root, refresh } = mount(create);
    await click('button');
    expect(root.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(false);
    await click('button[type=submit]');
    expect(create).toHaveBeenCalledExactlyOnceWith({
      kind: 'md',
      parentRelDir: 'Area',
      name: 'First.md',
      initialContent: 'First\n',
      clientMutationId: expect.any(String),
      projectId: 'a',
    });
    expect(editor.state.doc.toString()).toBe(doc);
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('keeps the original when the creation response is a replay and the destination could have changed', async () => {
    const { click, editor } = mount(() => ({ relPath: 'Area/First.md', replayed: true, operationId: 'replay' }));
    await click('button');
    await click('input[type=checkbox]');
    await click('button[type=submit]');
    expect(editor.state.doc.toString()).toBe(doc);
  });
  it('only links after success and preserves the line break in an undoable edit', async () => {
    const { click, editor } = mount(() => ({ relPath: 'Area/First.md' }));
    await click('button');
    await click('input[type=checkbox]');
    await click('button[type=submit]');
    expect(editor.state.doc.toString()).toBe('[[Area/First.md]]\nNext line');
    await vi.waitFor(() => expect(editor.focus).toHaveBeenCalled());
    let restored = '';
    expect(
      undo({
        state: editor.state,
        dispatch: (tx) => {
          restored = tx.state.doc.toString();
        },
      }),
    ).toBe(true);
    expect(restored).toBe(doc);
  });
  it.each(['selection', 'document'])('skips replacing a stale %s while a write is pending', async (kind) => {
    let complete!: () => void;
    const create = vi.fn(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ relPath: 'Area/First.md' });
        }),
    );
    const { click, editor, refresh } = mount(create);
    await click('button');
    await click('input[type=checkbox]');
    await click('button[type=submit]');
    editor.dispatch(
      kind === 'selection' ? { selection: { anchor: 1, head: 3 } } : { changes: { from: doc.length, insert: '!' } },
    );
    complete();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(editor.state.doc.toString()).toBe(kind === 'selection' ? doc : doc + '!');
  });
  it('retains both inputs on name collisions', async () => {
    const { click, editor, root } = mount(() => {
      throw new Error('FILE_ALREADY_EXISTS');
    });
    await click('button');
    await click('input[type=checkbox]');
    await click('button[type=submit]');
    expect(root.querySelector('[role=alert]')?.textContent).toContain('already');
    expect(root.querySelector<HTMLInputElement>('input[type=text]')?.value).toBe('First');
    expect(editor.state.doc.toString()).toBe(doc);
  });
  it('previews the dated journal section and stays on the source after appending', async () => {
    const { click, root, append, open, editor } = mount(vi.fn());
    await click('button:nth-of-type(2)');
    const target = dailySelectionTarget('Daily/{{date}}.md')!;
    expect(root.textContent).toContain(target.relPath);
    expect(root.textContent).toContain(target.section);
    await click('button[type=submit]');
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        relPath: target.relPath,
        journalDate: target.date,
        sectionHeading: '## Highlights',
        clientMutationId: expect.any(String),
      }),
    );
    expect(open).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(editor.focus).toHaveBeenCalled());
    expect(editor.state.doc.toString()).toBe(doc);
    [...root.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Open')?.click();
    expect(open).toHaveBeenCalledWith({ kind: 'file', relPath: target.relPath });
  });
  it('rejects ambiguous wiki syntax, read-only selection and hosts lacking support', () => {
    expect(captureSelection(source(true))).toBeUndefined();
    const embedded = source();
    embedded.dispatch({ changes: { from: 0, insert: '!' }, selection: { anchor: 1, head: 6 } });
    expect(captureSelection(embedded)?.canReplace).toBe(false);
    expect(canLinkSelection('A/note#anchor.md')).toBe(false);
    expect(canLinkSelection('A/测试 123.md')).toBe(true);
    expect(mount(vi.fn(), true).root.querySelector('.project-ghost-btn')).toBeNull();
  });
});

describe('Selection replacement boundaries', () => {
  it.each(['[Example](url)', '![Example](url)', '[[Example|title]]', '![[Example]]', '`Example`'])(
    'keeps a partially selected %s intact at either end, including its delimiters',
    (markup) => {
      const doc = 'Text ' + markup + ' seen';
      const start = 5;
      const end = start + markup.length;
      const state = EditorState.create({ doc, extensions: [markdown()] });
      const dispatch = vi.fn();
      for (let position = start + 1; position < end; position++) {
        for (const [anchor, head] of [
          [0, position],
          [doc.length, position],
          [start, position],
          [end, position],
        ]) {
          const editor = {
            state: state.update({ selection: { anchor, head } }).state,
            dispatch,
          } as unknown as EditorView;
          const selection = captureSelection(editor)!;
          expect(selection.text).toBe(doc.slice(Math.min(anchor, head), Math.max(anchor, head)));
          expect(selection.canReplace, 'cut at ' + position).toBe(false);
          expect(selection.replace(editor, 'Next.md')).toBe(false);
        }
      }
      expect(dispatch).not.toHaveBeenCalled();
      for (const [anchor, head] of [
        [0, start],
        [end, doc.length],
        [start, end],
      ]) {
        const editor = { state: state.update({ selection: { anchor, head } }).state } as EditorView;
        expect(captureSelection(editor)?.canReplace).toBe(true);
      }
    },
  );
});
