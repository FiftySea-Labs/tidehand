import { useProjectTabs } from '../../src/renderer/features/projects/useProjectTabs';
import { readConflictCopies } from '../../src/renderer/features/projects/editor/projectDraftStore';
import type { DraftActions } from '../../src/renderer/features/projects/projectDocumentState';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithProviders, flushUi, type RenderedView } from './render-helper';
import { ProjectFileStage } from '../../src/renderer/features/projects/ProjectFileStage';
import type { ProjectRecord } from '../../src/renderer/features/projects/live-types';
import {
  updateConflictCopies,
  loadProjectDraft,
  saveProjectDraft,
  writeProjectAutoSavePref,
} from '../../src/renderer/features/projects/editor/projectDraftStore';

vi.mock('../../src/renderer/features/projects/ProjectEditableDocView', () => ({
  ProjectEditableDocView: (props: { editDraft: string; onSave: () => void }) => (
    <button type="button" data-save onClick={props.onSave}>
      {props.editDraft}
    </button>
  ),
}));

let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.useRealTimers();
  localStorage.clear();
});
it.each(['copy', 'draft'])('keeps recovered %s pending across remount, manual save and auto-save', async (source) => {
  const disk = {
    relPath: 'a.md',
    content: 'new text',
    sha256: 'new-version',
    name: 'a.md',
    ext: '.md',
    capability: { tier: 'editable', editable: true },
  };
  const key = ['local', 'p', 'a.md'] as const;
  writeProjectAutoSavePref(true);
  if (source === 'copy')
    updateConflictCopies(...key, { add: { draft: 'old text', baseSha256: 'old-version', savedAt: 1 } });
  else
    await saveProjectDraft({
      hostId: 'local',
      projectId: 'p',
      relPath: 'a.md',
      draft: 'old text',
      baseSha256: 'old-version',
    });
  const write = vi.fn(() => ({ content: 'old text', sha256: 'saved' }));
  let actions: DraftActions | undefined;
  const mount = () =>
    renderWithProviders(
      () => (
        <ProjectFileStage
          project={{ id: 'p' } as ProjectRecord}
          selection={{ relPath: 'a.md', kind: 'file' }}
          canWrite
          canManage
          isFullWidth
          registerDraftActions={(value) => {
            actions = value;
          }}
          onOpenConversation={vi.fn()}
          onFileMutated={vi.fn()}
          onSelectEntry={vi.fn()}
        />
      ),
      { handlers: { 'projects.files.read': () => disk, 'projects.files.write': write } },
    );
  view = mount();
  await vi.waitFor(() =>
    expect(view?.container.querySelector('.project-external-conflict-actions button')).toBeTruthy(),
  );
  await flushUi();
  if (source === 'copy')
    view.container.querySelector<HTMLButtonElement>('.project-external-conflict-actions button')!.click();
  await flushUi();
  await vi.waitFor(async () => expect((await loadProjectDraft(...key))?.baseSha256).toBe('old-version'));
  expect(await actions?.save()).toBe(false);
  expect(write).not.toHaveBeenCalled();
  view.unmount();
  view = mount();
  await vi.waitFor(() => expect(view?.container.querySelector('[data-save]')?.textContent).toBe('old text'));
  expect(view.container.querySelector('.project-external-conflict-banner')).toBeTruthy();
  view.container.querySelector<HTMLButtonElement>('[data-save]')!.click();
  await flushUi();
  expect(write).not.toHaveBeenCalled();
  expect(await loadProjectDraft(...key)).toMatchObject({
    ...(source === 'copy' ? { pendingDecision: true } : {}),
    baseSha256: 'old-version',
    draft: 'old text',
  });
  view.container.querySelector<HTMLButtonElement>('.project-external-conflict-actions .project-neutral-cta')!.click();
  await flushUi();
  expect((await loadProjectDraft(...key))?.pendingDecision).toBeFalsy();
  view.container.querySelector<HTMLButtonElement>('[data-save]')!.click();
  await vi.waitFor(() =>
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ content: 'old text', expectedSha256: 'new-version' })),
  );
});

it('moves recovery copies by path segment without dropping existing copies', () => {
  const scope = ['host', 'a'] as const;
  const copy = { draft: 'old', baseSha256: 'version', savedAt: 2 };
  for (const path of ['a/x.md', 'ab/x.md']) updateConflictCopies(...scope, path, { add: copy });
  updateConflictCopies(...scope, 'b/x.md', { add: { ...copy, draft: 'existing', savedAt: 1 } });
  const failed = vi.fn();
  const tabs = useProjectTabs({ scope: () => [...scope], failed });
  tabs.move('a', 'b', 'dir');
  expect(failed).not.toHaveBeenCalled();
  expect(readConflictCopies(...scope, 'b/x.md').map((c) => c.draft)).toEqual(['old', 'existing']);
  expect(readConflictCopies(...scope, 'a/x.md')).toEqual([]);
  expect(readConflictCopies(...scope, 'ab/x.md')).toEqual([copy]);
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Quota');
  });
  try {
    tabs.move('ab/x.md', 'c.md', 'file');
  } finally {
    set.mockRestore();
  }
  expect(failed).toHaveBeenCalledOnce();
  expect(readConflictCopies(...scope, 'ab/x.md')).toEqual([copy]);
});
