import { createMemo, For } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection, ProjectListDirResponse } from './live-types';
import { requestTree, useDirectoryShortcuts } from './project-directory-shortcuts';
import { newEntryDirectory, parentDir } from './project-entry-navigation';

export function ProjectPathMenu(props: {
  projectId: string;
  selection: ProjectActiveSelection;
  canCreate?: boolean;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const shortcuts = useDirectoryShortcuts(() => props.projectId);
  const current = () => newEntryDirectory(props.selection);
  const listing = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () => ({
      projectId: props.projectId,
      relDir: parentDir(current()),
    }),
    false,
  );
  const entries = createMemo(() => {
    const paths = new Set(['']);
    for (let dir = current(); dir; dir = parentDir(dir)) paths.add(dir);
    for (const dir of [...shortcuts.pinned(), ...shortcuts.recent()]) paths.add(dir);
    if (listing.data()?.relDir === parentDir(current())) {
      for (const entry of listing.data()?.entries ?? []) if (entry.kind === 'dir') paths.add(entry.relPath);
    }
    return [...paths];
  });
  const run = (action: 'reveal' | 'new', path: string) => {
    props.onClose();
    requestTree({ projectId: props.projectId, action, path });
  };
  return (
    <div class="project-path-menu">
      <For each={entries()}>
        {(dir) => (
          <div class="project-workset-row">
            <button class="project-popover-item" type="button" title={dir} onClick={() => run('reveal', dir)}>
              <Icon
                name={shortcuts.pinned().includes(dir) ? 'pin' : shortcuts.recent().includes(dir) ? 'clock' : 'folder'}
                size="xs"
              />
              {dir || t('desktop.projects.settingsInboxDirRoot')}
            </button>
            {props.canCreate && !listing.data()?.entries.some((item) => item.relPath === dir && item.aiReadOnly) && (
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.navNewHere')}
                aria-label={t('desktop.projects.navNewHere') + ' ' + dir}
                onClick={() => run('new', dir)}
              >
                <Icon name="plus" size="xs" />
              </button>
            )}
          </div>
        )}
      </For>
    </div>
  );
}
