import { CompletionContext } from '@codemirror/autocomplete';
import { history, undo } from '@codemirror/commands';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { builtinWritingModule, rankWritingModules } from '@tidehand/composer-kit';
import { fillProjectSnippet, snippetContext } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDocumentMemory } from '../../src/renderer/features/projects/projectDocumentState';
import { ProjectTransferActions } from '../../src/renderer/features/projects/editor/ProjectTransferDialog';
import { ProjectSelectionScope } from '../../src/renderer/features/projects/editor/ProjectSelectionWorkflows';
import { documentSections, moveSection } from '../../src/renderer/features/projects/editor/document-sections';
import { blockEdit } from '../../src/renderer/features/projects/editor/ProjectBlocks';
import { insertWritingModule, writingFieldExtension } from '../../src/renderer/features/projects/editor/snippet-fields';
import { createSlashCommandCompletionSource } from '../../src/renderer/features/projects/editor/slashCommandExtension';
import { renderInlineTemplateBody } from '../../src/renderer/features/projects/editor/editorHelpers';
import { validInitialBody } from '../../src/renderer/features/projects/ProjectDraftMenu';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function editor(doc: string, anchor = 0, head = doc.length) {
  let state = EditorState.create({ doc, selection: { anchor, head }, extensions: [history()] });
  return {
    get state() {
      return state;
    },
    dom: document.body,
    focus: vi.fn(),
    dispatch: (spec: TransactionSpec) => {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
}
describe('writing modules', () => {
  it('keeps arbitrary Markdown literal and selects only explicit UTF-16 field ranges', () => {
    const text = '😀 {{title}} `code`\nAuthor';
    const part = fillProjectSnippet(
      {
        text,
        fields: [{ name: 'Author', type: 'author', required: true, from: text.indexOf('Author'), to: text.length }],
      },
      snippetContext('a/b.md'),
    )!;
    expect(part.missing).toEqual([0]);
    expect(part.text).toBe('😀 {{title}} `code`\n');
    expect(part.cursors[0]?.from).toBe(part.text.length);
    expect(
      fillProjectSnippet({ text, fields: [{ name: 'X', type: 'text', from: 1, to: 2 }] }, snippetContext('')),
    ).toBeUndefined();
  });
  it('navigates four built-in fields in both directions without persisting hints, then undoes the insertion', () => {
    const built = builtinWritingModule('## Meeting\n\nDecision\n\n- [ ] Action\n\nPerson\n\nDate', '## Parent\n');
    const filled = fillProjectSnippet(built, { date: '2026-12-30', title: '' })!;
    const view = new EditorView({ doc: '/meeting', extensions: [history(), writingFieldExtension] });
    try {
      insertWritingModule(view, 0, 8, filled);
      expect(view.state.doc.toString()).toContain('### Meeting');
      expect(view.state.doc.toString()).not.toContain('Action');
      expect(view.state.selection.main.head).toBe(filled.cursors[0]?.from);
      const key = (key: string, shiftKey = false) =>
        runScopeHandlers(view, new KeyboardEvent('keydown', { key, shiftKey }), 'editor');
      expect(key('Tab')).toBe(true);
      expect(view.state.selection.main.head).toBe(filled.cursors[1]?.from);
      key('Tab', true);
      expect(view.state.selection.main.head).toBe(filled.cursors[0]?.from);
      key('Escape');
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('/meeting');
    } finally {
      view.destroy();
    }
  });
  it('ranks exact before starred matches and ignores code and URL slash sequences', () => {
    const a = { name: 'Weekly plan', text: 'copy', starred: true, id: 'a' };
    const b = { name: 'Weekly', text: 'note', id: 'b' };
    expect(rankWritingModules([a, b], 'Weekly')).toEqual([b, a]);
    expect(rankWritingModules([b, a], '')).toEqual([a, b]);
    const source = createSlashCommandCompletionSource();
    for (const doc of ['```js\n/meeting', 'inline ` /meeting', 'https://abc/meeting', 'a/b/meeting']) {
      expect(source(new CompletionContext(EditorState.create({ doc }), doc.length, false))).toBeNull();
    }
    const template = {
      id: 't',
      label: 'T',
      fileNameTemplate: '{{title}}',
      bodyTemplate: '---\nkey: value\n---\n{{title}}',
    };
    expect(renderInlineTemplateBody(template, new Date(), 'Report')).toBe('Report');
    expect(renderInlineTemplateBody({ ...template, fileNameTemplate: '{{seq}}' }, new Date(), 'Report')).toBe('');
  });
  it('identifies repeated headings by position and moves a complete section without changing newline style', () => {
    const root = '---\r\n# fake\r\n---\r\n# Parent\r\n';
    const first = '## Repeat\r\n### Child\r\n~~~\r\n## example\r\n~~~\r\n';
    const second = '## Repeat\r\n|a|b|';
    const text = root + first + second;
    const headings = documentSections(text);
    expect(headings.map((h) => h.line)).toEqual([4, 5, 6, 10]);
    expect(headings[1]?.to).toBe(root.length + first.length);
    expect(moveSection(text, 5, 6)).toBeUndefined();
    expect(moveSection(text, 5, 10)?.insert).toBe(second + '\r\n' + first.slice(0, -2));
  });
  it('previews full lines and refuses transformations spanning fenced code or YAML', () => {
    expect(blockEdit(editor('  A\n\nB', 1, 6), 'quote')?.changes.insert).toBe('  > A\n\n> B');
    expect(blockEdit(editor('---\na: 1\n---\n# Heading'), 'task')).toBeUndefined();
    expect(blockEdit(editor('a\n~~~\ncode\n~~~'), 'task')).toBeUndefined();
    expect(validInitialBody('  ')).toBe(false);
    expect(validInitialBody('a'.repeat(1024 * 1024 + 1))).toBe(false);
  });
});

describe('copy before deleting a source selection', () => {
  let rendered: RenderedView | undefined;
  afterEach(() => {
    rendered?.unmount();
    rendered = undefined;
  });
  async function mount(mode: 'ok' | 'lost' | 'late') {
    const original = editor('Chosen\nOther', 0, 6);
    const target = '## A\r\nText\r\n## A\r\nTail';
    const read = vi.fn(() => ({
      relPath: 'target.md',
      sha256: 'before',
      content: target,
      capability: { editable: true, tier: 'editable' },
    }));
    const append = vi.fn((data?: Record<string, unknown>) => {
      if (mode === 'lost') throw new Error('HOST_OFFLINE');
      if (mode === 'late') original.dispatch({ selection: { anchor: 1 } });
      return {
        relPath: 'target.md',
        sha256: 'after',
        operationId: data?.clientMutationId,
        moveAccepted: data?.moveIntent,
      };
    });
    const status = vi.fn(() => ({ state: 'unknown' }));
    rendered = renderWithProviders(
      () => (
        <ProjectSelectionScope
          value={{
            project: { id: 'p' },
            selection: { kind: 'file', relPath: 'source.md' },
            dailyJournalEnabled: false,
            canWrite: true,
            canManage: true,
            onFileMutated: vi.fn(),
            onSelectEntry: vi.fn(),
          }}
        >
          <ProjectTransferActions
            projectId="p"
            relPath="source.md"
            memory={createDocumentMemory()}
            editor={() => original}
          />
        </ProjectSelectionScope>
      ),
      {
        handlers: {
          'projects.files.read': read,
          'projects.files.append': append,
          'projects.operations.status': status,
        },
      },
    );
    const root = rendered.container;
    const click = async (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      await flushUi();
    };
    await click('button:nth-child(2)');
    const input = root.querySelector<HTMLInputElement>('dialog input')!;
    input.value = 'target.md';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    await click('.project-writing-row button');
    await click('.project-section-select');
    await vi.waitFor(() => expect(root.querySelectorAll('[role="option"]').length).toBeGreaterThan(1));
    root.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!.click();
    await flushUi();
    expect(original.state.doc.toString()).toBe('Chosen\nOther');
    await click('.project-neutral-cta');
    return { original, append, status, click };
  }
  it('appends at the exact physical heading boundary, then deletes only the unchanged source', async () => {
    const { append, original } = await mount('ok');
    expect(append).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedSha256: 'before',
        insertAt: 12,
        exactMarkdown: true,
        moveIntent: true,
        content: 'Chosen',
        createIfMissing: false,
      }),
    );
    expect(original.state.doc.toString()).toBe('\nOther');
    let restored = '';
    undo({
      state: original.state,
      dispatch: (tx) => {
        restored = tx.state.doc.toString();
      },
    });
    expect(restored).toBe('Chosen\nOther');
  });
  it('retains the source when the selection changed before the receipt arrived', async () => {
    const { original } = await mount('late');
    expect(original.state.doc.toString()).toBe('Chosen\nOther');
  });
  it('checks status instead of replaying an ambiguous write', async () => {
    const { append, original, status, click } = await mount('lost');
    await click('.project-neutral-cta');
    expect(status).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledOnce();
    expect(original.state.doc.toString()).toBe('Chosen\nOther');
  });
});
