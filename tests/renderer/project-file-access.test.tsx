import { createSignal } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteContextProvider } from '../../src/renderer/app/remote-context';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { ProjectSecondaryDocPane } from '../../src/renderer/features/projects/ProjectSecondaryDocPane';
import { createDirectoryShortcuts } from '../../src/renderer/features/projects/project-directory-shortcuts';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  localStorage.clear();
});

it.each([
  ['photo.png', true],
  ['photo.png', false],
  ['note.md', true],
  ['note.md', false],
] as const)('isolates split reads of %s across grant changes (delayed response: %s)', async (path, delayed) => {
  const host = createPreviewRemoteClientsState('multi').hosts[0]!;
  const [version, setVersion] = createSignal(2);
  const pending = Promise.withResolvers<unknown>();
  const read = vi.fn(() => {
    if (version() === 2) return pending.promise;
    throw new Error('ACL_FORBIDDEN');
  });
  view = renderWithProviders(
    () => (
      <RemoteContextProvider
        activeHost={() => ({ ...host, effectiveAcl: { ...host.effectiveAcl!, aclVersion: version() } })}
        canManage={() => false}
        onSwitchToLocal={async () => {}}
      >
        <ProjectSecondaryDocPane
          projectId="p"
          selection={{ kind: 'file', relPath: path }}
          onFocusInMain={vi.fn()}
          onClose={vi.fn()}
        />
      </RemoteContextProvider>
    ),
    { remoteHost: host, handlers: { 'projects.files.read': read } },
  );
  await flushUi();
  const data = path.endsWith('.png')
    ? { relPath: path, ext: '.png', dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png' }
    : { relPath: path, ext: '.md', content: 'pending old preview' };
  if (!delayed) {
    pending.resolve(data);
    await flushUi();
    if (path.endsWith('.png')) expect(view.container.querySelector('img')).toBeTruthy();
    else expect(view.container.textContent).toContain('pending old preview');
  }
  setVersion(3);
  await flushUi();
  pending.resolve(data);
  await flushUi();
  expect(view.container.querySelector('img')).toBeNull();
  expect(view.container.textContent).not.toContain('pending old preview');
  expect(read).toHaveBeenCalledTimes(2);
});

it('revokes a single pin immediately even if another validation stalls and the next one goes offline', async () => {
  const [revision, update] = createSignal(0);
  let dirs!: ReturnType<typeof createDirectoryShortcuts>;
  const pending = Promise.withResolvers<unknown>();
  function Stage() {
    dirs = createDirectoryShortcuts(() => 'p', revision);
    return <span>{dirs.pinned().join(',')}</span>;
  }
  view = renderWithProviders(() => <Stage />, {
    handlers: {
      'projects.files.listDir': ({ relDir } = {}) => {
        if (revision() === 1 && relDir === 'B') return pending.promise;
        if (revision() && relDir === 'A') throw new Error(revision() === 1 ? 'FILE_NOT_FOUND' : 'HOST_OFFLINE');
        return { relDir };
      },
    },
  });
  await flushUi();
  dirs.toggle('A');
  await flushUi();
  dirs.toggle('B');
  await flushUi();
  expect(dirs.pinned()).toEqual(['B', 'A']);
  update(1);
  await flushUi();
  expect(dirs.pinned()).toEqual(['B']);
  update(2);
  await flushUi();
  pending.resolve({ relDir: 'B' });
  await flushUi();
  expect(dirs.pinned()).toEqual(['B']);
});
