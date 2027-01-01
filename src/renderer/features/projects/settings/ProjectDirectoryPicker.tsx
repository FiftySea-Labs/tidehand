import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import type { ProjectFileEntry } from '../live-types';

export function ProjectDirectoryPicker(props: {
  projectId: string;
  mode: 'single' | 'multi';
  selected?: string;
  selectedList?: readonly string[];
  allowRoot?: boolean;
  busy?: boolean;
  onSelectSingle?: (relDir: string | null) => void;
  onToggleMulti?: (relDir: string) => void;
  onClose?: () => void;
}) {
  const { t } = usePreferences();
  const [currentDir, setCurrentDir] = createSignal('');

  const listQuery = createHostQuery<{ relDir: string; entries: ProjectFileEntry[] }>(
    'projects.files.listDir',
    () => ({ projectId: props.projectId, relDir: currentDir() }),
    false,
  );

  const folders = createMemo(() => (listQuery.data()?.entries ?? []).filter((e) => e.kind === 'dir'));

  function navigateUp() {
    const cur = currentDir();
    if (!cur) return;
    const idx = cur.lastIndexOf('/');
    setCurrentDir(idx > 0 ? cur.slice(0, idx) : '');
  }

  function isSelected(relPath: string): boolean {
    if (props.mode === 'single') return (props.selected ?? '') === relPath;
    const lower = relPath.toLowerCase();
    return (props.selectedList ?? []).some((p) => p.toLowerCase() === lower);
  }

  return (
    <div class="ps-dir-picker" data-testid="project-dir-picker">
      <div class="ps-dir-picker-bar">
        <button type="button" class="project-ghost-btn" disabled={!currentDir()} onClick={navigateUp}>
          <Icon name="back" size="xs" />
          <span>{currentDir() || t('desktop.projects.settingsInboxDirRoot')}</span>
        </button>
        <div class="ps-dir-picker-bar-actions">
          <Show when={props.mode === 'single' && (props.allowRoot || currentDir())}>
            <button
              type="button"
              class="project-ghost-btn"
              disabled={props.busy}
              onClick={() => props.onSelectSingle?.(currentDir() || null)}
            >
              <Icon name="check" size="xs" />
              <span>{t('desktop.projects.settingsInboxDirSelectHere')}</span>
            </button>
          </Show>
          <Show when={props.onClose}>
            <button
              type="button"
              class="project-ghost-btn"
              data-escape-dismiss="true"
              onClick={() => props.onClose?.()}
            >
              {t('desktop.projects.sharingPickerDone')}
            </button>
          </Show>
        </div>
      </div>

      <div class="ps-dir-picker-list">
        <For each={folders()} fallback={<div class="ps-muted-empty">{t('desktop.projects.emptyFolder')}</div>}>
          {(entry) => {
            const active = () => isSelected(entry.relPath);
            return (
              <div class="ps-dir-picker-item">
                <button
                  type="button"
                  class={['ps-dir-picker-toggle', { 'is-selected': active() }]}
                  disabled={props.busy}
                  onClick={() => {
                    if (props.mode === 'single') props.onSelectSingle?.(entry.relPath);
                    else props.onToggleMulti?.(entry.relPath);
                  }}
                >
                  <Icon name="folder" size="xs" />
                  <span class="ps-dir-picker-name">{entry.name}</span>
                  <Show when={active()}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
                <button
                  type="button"
                  class="project-ghost-btn ps-dir-picker-open"
                  aria-label={t('desktop.projects.sharingPickerBrowse')}
                  onClick={() => setCurrentDir(entry.relPath)}
                >
                  <Icon name="next" size="xs" />
                </button>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}
