import { afterEach, expect, it, vi } from 'vitest';
import { renderWithProviders, flushUi, type RenderedView } from './render-helper';
import { ProjectFileStage } from '../../src/renderer/features/projects/ProjectFileStage';
import type { ProjectRecord } from '../../src/renderer/features/projects/live-types';
import {
  updateConflictCopies,
  loadProjectDraft,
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
it('keeps a recovered copy pending across remount, manual save and auto-save', async () => {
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
  updateConflictCopies(...key, { add: { draft: 'old text', baseSha256: 'old-version', savedAt: 1 } });
  const write = vi.fn(() => ({ content: 'old text', sha256: 'saved' }));
  const mount = () =>
    renderWithProviders(
      () => (
        <ProjectFileStage
          project={{ id: 'p' } as ProjectRecord}
          selection={{ relPath: 'a.md', kind: 'file' }}
          canWrite
          canManage
          isFullWidth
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
  view.container.querySelector<HTMLButtonElement>('.project-external-conflict-actions button')!.click();
  await flushUi();
  await vi.waitFor(async () => expect((await loadProjectDraft(...key))?.baseSha256).toBe('old-version'));
  view.unmount();
  view = mount();
  await vi.waitFor(() => expect(view?.container.querySelector('[data-save]')?.textContent).toBe('old text'));
  expect(view.container.querySelector('.project-external-conflict-banner')).toBeTruthy();
  view.container.querySelector<HTMLButtonElement>('[data-save]')!.click();
  await flushUi();
  expect(write).not.toHaveBeenCalled();
  expect(await loadProjectDraft(...key)).toMatchObject({ pendingDecision: true, draft: 'old text' });
  view.container.querySelector<HTMLButtonElement>('.project-external-conflict-actions .project-neutral-cta')!.click();
  await flushUi();
  expect((await loadProjectDraft(...key))?.pendingDecision).toBeFalsy();
  view.container.querySelector<HTMLButtonElement>('[data-save]')!.click();
  await vi.waitFor(() =>
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ content: 'old text', expectedSha256: 'new-version' })),
  );
});
