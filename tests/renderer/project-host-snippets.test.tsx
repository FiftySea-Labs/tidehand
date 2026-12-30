import { history, undo } from '@codemirror/commands';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSnippetLibrary,
  ProjectSnippetSave,
} from '../../src/renderer/features/projects/editor/ProjectHostSnippets';
import { createDocumentMemory } from '../../src/renderer/features/projects/projectDocumentState';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const excerpt = '## Meeting\n\n- [ ] 访谈 📝\n';
const doc = excerpt + 'Keep this line';
const snippet = { id: 's', name: 'Next', text: '- [ ] Discuss\n', updatedAt: 123 };

describe('Private project snippets', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
  });
  function mount(legacy = false) {
    let state = EditorState.create({ doc, selection: { anchor: 0, head: excerpt.length }, extensions: [history()] });
    const editor = {
      get state() {
        return state;
      },
      dom: document.body,
      dispatch: (tx: TransactionSpec) => {
        state = state.update(tx).state;
      },
      focus: vi.fn(),
    } as unknown as EditorView;
    const memory = createDocumentMemory();
    const save = vi.fn(() => ({ snippet }));
    const list = vi.fn(() => ({ snippets: [snippet] }));
    const remove = vi.fn(() => ({ deleted: true }));
    const close = vi.fn();
    const source = { editor: () => editor, projectId: 'p', relPath: 'a.md' };
    view = renderWithProviders(
      () => (
        <>
          <ProjectSnippetSave {...source} memory={memory} />
          <ProjectSnippetLibrary {...source} close={close} />
        </>
      ),
      {
        handlers: {
          'projects.snippets.save': save,
          'projects.snippets.list': list,
          'projects.snippets.delete': remove,
        },
        remoteHost: legacy
          ? { ...createPreviewRemoteClientsState('multi').hosts[0]!, capabilities: ['projects-v10'] }
          : undefined,
      },
    );
    const root = view.container;
    const click = async (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      await flushUi();
    };
    const browse = async () => {
      await click('.project-ghost-btn + .project-ghost-btn');
      await vi.waitFor(() => expect(root.querySelector('.project-snippet-preview')).toBeTruthy());
    };
    return { editor, memory, save, list, remove, close, root, click, browse };
  }
  it('keeps the original Markdown in memory without sending the selection to the host', async () => {
    const { editor, memory, save, click } = mount();
    await click('button');
    await click('.project-modal-actions button:nth-child(2)');
    expect(memory.snippets()).toEqual([excerpt]);
    expect(save).not.toHaveBeenCalled();
    expect(editor.state.doc.toString()).toBe(doc);
  });
  it('suggests the heading and sends the exact selection only on explicit save', async () => {
    const { root, save, click, memory } = mount();
    await click('button');
    expect(root.querySelector<HTMLInputElement>('input[type=text]')?.value).toBe('Meeting');
    expect(save).not.toHaveBeenCalled();
    await click('button[type=submit]');
    expect(save).toHaveBeenCalledExactlyOnceWith({ projectId: 'p', name: 'Meeting', text: excerpt });
    expect(memory.snippets()).toEqual([]);
  });
  it('uses only local memory when the host has no snippets capability', async () => {
    const { root, save, list, memory, click } = mount(true);
    expect(root.querySelectorAll('button')).toHaveLength(1);
    await click('button');
    expect(memory.snippets()).toEqual([excerpt]);
    expect(save).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
  it('inserts into the original range with one undo step', async () => {
    const { editor, list, browse, click, close } = mount();
    await browse();
    expect(list).toHaveBeenCalledExactlyOnceWith({ projectId: 'p' });
    await click('.project-snippet-preview');
    expect(editor.state.doc.toString()).toBe(snippet.text + 'Keep this line');
    expect(close).toHaveBeenCalledOnce();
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
  it('does not overwrite a selection changed while browsing', async () => {
    const { editor, browse, click } = mount();
    await browse();
    editor.dispatch({ selection: { anchor: 2 } });
    await click('.project-snippet-preview');
    expect(editor.state.doc.toString()).toBe(doc);
    expect(editor.state.selection.main.head).toBe(2);
  });
  it('requires confirmation to remove a saved item and leaves the file intact', async () => {
    const { editor, browse, click, remove, root } = mount();
    await browse();
    await click('.project-snippet-row .icon-button');
    expect(remove).not.toHaveBeenCalled();
    await click('.project-snippet-list button:last-child');
    expect(remove).toHaveBeenCalledExactlyOnceWith({ projectId: 'p', id: 's', expectedRevision: 0 });
    expect(root.querySelector('.project-snippet-preview')).toBeNull();
    expect(editor.state.doc.toString()).toBe(doc);
  });
});
