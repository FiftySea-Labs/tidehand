import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceFilesPanel } from '../../src/renderer/features/bots/WorkspaceFilesPanel';
import { COMPOSER_FILE_DRAG_MIME, type WorkspaceTreeEntry } from '../../src/renderer/features/bots/files/file-format';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeEntries(): WorkspaceTreeEntry[] {
  return [
    {
      path: '/ws/src',
      displayPath: 'src',
      name: 'src',
      rootLabel: 'ws',
      size: 0,
      mtimeMs: Date.now() - 10_000,
      kind: 'directory',
      writable: true,
    },
    {
      path: '/ws/report.final.md',
      displayPath: 'report.final.md',
      name: 'report.final.md',
      rootLabel: 'ws',
      size: 256,
      mtimeMs: Date.now() - 5_000,
      kind: 'file',
      writable: true,
    },
  ];
}

describe('WorkspaceFilesPanel desktop interactions & CR regressions', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('reactively enters inline rename mode via F2 with basename stem selected and commits rename', async () => {
    const renameCalls: Array<Record<string, unknown>> = [];
    const entries = makeEntries();

    view = renderWithProviders(() => <WorkspaceFilesPanel botId="bot-files-1" workspacePath="/ws" />, {
      language: 'zh-CN',
      handlers: {
        'workspace.listDir': () => ({
          roots: [{ label: 'ws', writable: true }],
          dirPath: '',
          entries,
          truncated: false,
        }),
        'workspace.watchStart': () => ({ watchId: 'w1', active: true }),
        'workspace.watchStop': () => ({ ok: true }),
        'worktrees.list': () => [],
        'workspace.renameEntry': (params) => {
          renameCalls.push(params as Record<string, unknown>);
          return {
            ok: true,
            oldDisplayPath: 'report.final.md',
            entry: { ...entries[1]!, name: 'summary.md', displayPath: 'summary.md', path: '/ws/summary.md' },
          };
        },
      },
    });
    await flushUi();

    const viewport = view.container.querySelector<HTMLDivElement>('.workspace-tree-viewport');
    expect(viewport).not.toBeNull();

    // Navigate down twice with ArrowDown to select `report.final.md` (index 1: src -> report.final.md).
    viewport!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi();
    viewport!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi();

    // Trigger inline rename via F2 — must reactively swap row into `.workspace-tree-inline-input`.
    viewport!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    await flushUi();

    const input = view.container.querySelector<HTMLInputElement>('.workspace-tree-inline-input');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('report.final.md');
    expect(input!.selectionStart).toBe(0);
    expect(input!.selectionEnd).toBe('report.final'.length);

    input!.value = 'summary.md';
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    expect(renameCalls.length).toBe(1);
    expect(renameCalls[0]).toMatchObject({ botId: 'bot-files-1', newName: 'summary.md' });
  });

  it('stops propagation of external file drops and internal drags so parent chat drop host is never triggered', async () => {
    const parentDragOver = vi.fn();
    const parentDrop = vi.fn();
    const copyCalls: Array<Record<string, unknown>> = [];

    view = renderWithProviders(
      () => (
        <div onDragOver={parentDragOver} onDrop={parentDrop}>
          <WorkspaceFilesPanel botId="bot-files-2" workspacePath="/ws" />
        </div>
      ),
      {
        language: 'en',
        handlers: {
          'workspace.listDir': () => ({
            roots: [{ label: 'ws', writable: true }],
            dirPath: '',
            entries: makeEntries(),
            truncated: false,
          }),
          'workspace.watchStart': () => ({ watchId: 'w2', active: true }),
          'workspace.watchStop': () => ({ ok: true }),
          'worktrees.list': () => [],
          'workspace.copyIntoDir': (params) => {
            copyCalls.push(params as Record<string, unknown>);
            return { ok: true, copied: [] };
          },
        },
      },
    );
    await flushUi();

    const viewport = view.container.querySelector<HTMLDivElement>('.workspace-tree-viewport')!;

    // 1. Internal file drag dropped back inside files panel must NOT bubble to parent chat container.
    const internalDrop = new Event('drop', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { types: string[]; files: File[] };
    };
    internalDrop.dataTransfer = { types: [COMPOSER_FILE_DRAG_MIME, 'text/plain'], files: [] };
    viewport.dispatchEvent(internalDrop);
    await flushUi();
    expect(parentDrop).not.toHaveBeenCalled();

    // 2. External OS file drop onto files viewport must be handled here and stopped from bubbling to parent.
    const extFile = Object.assign(new File(['hello'], 'ext.txt', { type: 'text/plain' }), {
      path: '/tmp/ext.txt',
    });
    const externalDragOver = new Event('dragover', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { types: string[]; dropEffect: string };
    };
    externalDragOver.dataTransfer = { types: ['Files'], dropEffect: '' };
    viewport.dispatchEvent(externalDragOver);

    const externalDrop = new Event('drop', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { types: string[]; files: File[] };
    };
    externalDrop.dataTransfer = { types: ['Files'], files: [extFile] };
    viewport.dispatchEvent(externalDrop);
    await flushUi();

    expect(parentDragOver).not.toHaveBeenCalled();
    expect(parentDrop).not.toHaveBeenCalled();
    expect(copyCalls.length).toBe(1);
    expect(copyCalls[0]).toMatchObject({ botId: 'bot-files-2', sourcePaths: ['/tmp/ext.txt'] });
  });
});
