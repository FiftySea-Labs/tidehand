import { EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSelectionScope,
  ProjectSelectionWorkflows,
} from '../../src/renderer/features/projects/editor/ProjectSelectionWorkflows';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { ProjectSnippetLibrary } from '../../src/renderer/features/projects/editor/ProjectHostSnippets';
import { resolveAndOpenProjectLink } from '../../src/renderer/features/projects/editor/projectReadingActions';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sourcePath = '访谈/记录.md';
const image = '摘要\n![图](./附件/图.png "保留")';
const rewritten = '摘要\n![图](../访谈/附件/图.png "保留")';
let view: RenderedView | undefined;

afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.restoreAllMocks();
});

function mount(doc = image, to = doc.length, result = '周报/摘要.md') {
  let state = EditorState.create({ doc, selection: { anchor: 0, head: to } });
  const editor = {
    get state() {
      return state;
    },
    dispatch: (tx: TransactionSpec) => {
      state = state.update(tx).state;
    },
    focus: vi.fn(),
  } as unknown as EditorView;
  const create = vi.fn(() => ({ relPath: result }));
  const append = vi.fn(({ relPath }: Record<string, unknown> = {}) => ({ relPath }));
  const resolve = vi.fn(({ query }: Record<string, unknown> = {}) =>
    query === '访谈/附件/图.png'
      ? { found: true, relPath: query, source: 'project_exact', entryKind: 'file' }
      : { found: false },
  );
  const remoteHost = { ...createPreviewRemoteClientsState('multi').hosts[0]!, capabilities: ['project-selection-v1'] };
  view = renderWithProviders(
    () => (
      <ProjectSelectionScope
        value={{
          project: { id: 'a' },
          selection: { kind: 'file', relPath: sourcePath },
          dailyJournalEnabled: true,
          canWrite: true,
          canManage: true,
          onFileMutated: vi.fn(),
          onSelectEntry: vi.fn(),
          obsidianNewFileFolder: '周报',
          obsidianDailyNotesPathTemplate: '日记/{{date}}.md',
        }}
      >
        <ProjectSelectionWorkflows projectId="a" relPath={sourcePath} editor={() => editor} />
      </ProjectSelectionScope>
    ),
    {
      remoteHost,
      handlers: {
        'projects.files.createEntry': create,
        'projects.files.append': append,
        'projects.files.resolve': resolve,
        'projects.files.listDir': () => ({ entries: [] }),
      },
    },
  );
  const root = view.container;
  const click = async (selector: string) => {
    root.querySelector<HTMLButtonElement>(selector)!.click();
    await flushUi();
  };
  return { root, editor, click, create, append, resolve, remoteHost };
}

describe('Project Markdown transfers', () => {
  it('previews and creates with the original image target across directories', async () => {
    const { click, create, root } = mount();
    await click('button');
    expect(root.textContent).toContain(rewritten);
    await click('button[type=submit]');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ parentRelDir: '周报', initialContent: rewritten }));
  });

  it('rebases image paths before quoting each line of a journal entry', async () => {
    const { click, append } = mount();
    await click('button:nth-of-type(2)');
    await click('button[type=submit]');
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ content: '> ' + rewritten.replace('\n', '\n> ') }));
  });

  it('recomputes the preview when choosing the original directory', async () => {
    const { click, root, create } = mount();
    await click('button');
    await click('.project-dir-target');
    await click('[title="访谈"]');
    expect(root.textContent).toContain(image);
    await click('button[type=submit]');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ parentRelDir: '访谈', initialContent: image }));
  });

  it.each([
    ['摘要\n[参考][链接]\n\n[链接]: ./目标.md', '摘要\n[参考][链接]'],
    ['摘要\n[文档](../../../secret)', '摘要\n[文档](../../../secret)'],
    ['摘要\n[[示例]]', '摘要\n[[示例]]'],
    ['摘要\n[链接](./记录.md)', '摘要\n[链'],
  ])('requires an explicit literal copy for uncertain links in %s', async (doc, selection) => {
    const { click, root, create, editor, resolve } = mount(doc, selection.length);
    await click('button');
    expect(root.querySelector('input[type=checkbox]')).toBeNull();
    expect(root.querySelector('[role=alert]')).toBeTruthy();
    expect(root.querySelector('.project-neutral-cta')?.textContent).toBe('Copy as written');
    root.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    expect(resolve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await click('.project-neutral-cta');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ initialContent: selection }));
    expect(editor.state.doc.toString()).toBe(doc);
  });

  it('keeps the entire source on a different returned path', async () => {
    const { click, root, editor } = mount(image, image.length, '其他/摘要.md');
    await click('button');
    await click('input[type=checkbox]');
    await click('button[type=submit]');
    expect(editor.state.doc.toString()).toBe(image);
    expect(root.textContent).toContain('其他/摘要.md');
  });

  it('rechecks exact readability and disables replacement if the host now returns a filename match', async () => {
    const { click, create, editor, resolve, root } = mount();
    await click('button');
    await click('input[type=checkbox]');
    resolve.mockReturnValue({
      found: true,
      source: 'project_bfs_unique',
      relPath: '周报/附件/图.png',
      entryKind: 'file',
    });
    await click('button[type=submit]');
    expect(create).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain('周报/附件/图.png');
    expect(root.querySelector('input[type=checkbox]')).toBeNull();
    await click('.project-neutral-cta');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ initialContent: image }));
    expect(editor.state.doc.toString()).toBe(image);
  });

  it.each(['principalId', 'aclVersion'])('rejects changes to %s after preview', async (field) => {
    const { click, create, remoteHost } = mount();
    await click('button');
    if (field === 'principalId') remoteHost.effectiveAcl!.principalId += '-new';
    else remoteHost.effectiveAcl!.aclVersion++;
    await click('button[type=submit]');
    expect(create).not.toHaveBeenCalled();
  });

  it('warns on a legacy snippet without guessing the origin or altering the inserted text', async () => {
    let state = EditorState.create({});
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
    view = renderWithProviders(
      () => <ProjectSnippetLibrary projectId="a" relPath="周报/摘要.md" editor={() => editor} close={vi.fn()} />,
      {
        handlers: { 'projects.snippets.list': () => ({ snippets: [{ id: 'a', text: image, name: '旧片段' }] }) },
      },
    );
    const { container } = view;
    container.querySelector('button')!.click();
    await vi.waitFor(() => expect(container.querySelector('.project-snippet-preview')).toBeTruthy());
    container.querySelector<HTMLButtonElement>('.project-snippet-preview')!.click();
    await flushUi();
    expect(editor.state.doc.toString()).toBe(image);
    expect(container.textContent).toContain('Check its links');
  });

  it('opens an extracted relative link with its anchor and rejects a same-name fallback', async () => {
    const { resolve, create } = mount();
    const relPath = '周报/摘要.md';
    const params: Parameters<typeof resolveAndOpenProjectLink>[0] = {
      projectId: 'a',
      rawTarget: '../访谈/记录.md?print#节',
      currentFile: {
        relPath,
        name: '摘要.md',
        ext: '.md',
        size: 1,
        mtimeMs: 1,
        capability: { relPath, tier: 'editable', editable: true, aiReadOnly: false },
      },
      outlineHeadings: [],
      onJumpHeading: vi.fn(),
      onJumpPdfPage: vi.fn(),
      onSetPendingAnchor: vi.fn(),
      onNavigate: vi.fn(),
      onNotFound: vi.fn(),
      canCreateOnMiss: true,
    };
    resolve.mockReturnValueOnce({ found: true, source: 'project_exact', relPath: sourcePath, entryKind: 'file' });
    await resolveAndOpenProjectLink(params);
    expect(params.onNavigate).toHaveBeenCalledWith({ kind: 'file', relPath: sourcePath });
    expect(params.onSetPendingAnchor).toHaveBeenCalledWith('节');
    resolve.mockReturnValueOnce({
      found: true,
      source: 'project_bfs_unique',
      relPath: '周报/记录.md',
      entryKind: 'file',
    });
    await resolveAndOpenProjectLink(params);
    expect(params.onNavigate).toHaveBeenCalledOnce();
    expect(params.onNotFound).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });
});
