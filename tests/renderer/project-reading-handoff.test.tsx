import { afterEach, expect, it, vi } from 'vitest';
import { ProjectReading } from '../../src/renderer/features/projects/ProjectReading';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';
import type { ProjectFileReadResult } from '../../src/renderer/features/projects/live-types';

let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

it('sends only a saved position on request and opens changed files without stale lines', async () => {
  const onOpen = vi.fn();
  const position = { relPath: 'notes/plan.md', sha256: 'v1', line: 2, updatedAt: 2 };
  const file = { ...position, content: 'private\nbody' } as unknown as ProjectFileReadResult;
  const send = vi.fn();
  view = renderWithProviders(() => <ProjectReading projectId="project" file={file} onOpen={onOpen} />, {
    handlers: {
      'projects.reading.list': () => ({ enabled: true, positions: [position] }),
      'projects.reading.update': (input) => {
        send(input);
        return { enabled: true, positions: [position] };
      },
      'projects.files.read': () => ({ ...file, sha256: 'v2' }),
    },
  });
  await flushUi();
  const click = (label: string) =>
    [...view!.container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click();
  expect(send).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  click('Continue reading');
  await flushUi();
  expect(onOpen).toHaveBeenCalledWith({ kind: 'file', relPath: position.relPath });
  click('Share reading position');
  await flushUi();
  expect(send).toHaveBeenCalledWith({
    action: 'share',
    projectId: 'project',
    relPath: position.relPath,
    sha256: 'v1',
    line: 1,
  });
});
