import { createMemo, createSignal, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection, ProjectFileEntry } from './live-types';
import { collapseSources, selectProjectRows } from './project-entry-navigation';

export function createTreeSelection(
  roots: () => readonly ProjectFileEntry[],
  children: () => Record<string, ProjectFileEntry[]>,
  activePath: () => string | undefined,
) {
  const [selected, setSelected] = createSignal<ProjectFileEntry[]>([]);
  let anchor: string | undefined;
  let anchorActivePath: string | undefined;
  let single = false;
  const paths = createMemo(() => new Set(selected().map((entry) => entry.relPath)));
  const items = createMemo(() => collapseSources(selected()));
  const clear = () => {
    setSelected([]);
    anchor = undefined;
    anchorActivePath = undefined;
    single = false;
  };
  const onClick = (entry: ProjectFileEntry, e: MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      const visible: ProjectFileEntry[] = [];
      const visit = (entries: readonly ProjectFileEntry[]) => {
        for (const item of entries) {
          visible.push(item);
          if (item.kind === 'dir' && Object.hasOwn(children(), item.relPath)) visit(children()[item.relPath]!);
        }
      };
      if (e.shiftKey || single) visit(roots());
      const active = activePath();
      const start = single && active !== anchor && active !== anchorActivePath ? undefined : anchor;
      const seed = single ? visible.find((item) => item.relPath === start) : undefined;
      single = false;
      setSelected((current) => selectProjectRows(visible, seed ? [seed] : current, entry, start, e.shiftKey));
      if (!e.shiftKey || !anchor) anchor = entry.relPath;
      return true;
    }
    clear();
    single = true;
    anchor = entry.relPath;
    anchorActivePath = activePath();
    return false;
  };
  return { selected, paths, items, onClick, clear, setSelected };
}

export function ProjectTreeSelection(props: {
  entries: ProjectFileEntry[];
  canMove: boolean;
  onClear: () => void;
  onMove: () => void;
  onScope: (paths: string[]) => void;
  onQuote?: (entries: ProjectActiveSelection[]) => void;
}) {
  const { t, formatError } = usePreferences();
  const dirs = () => props.entries.filter((item) => item.kind === 'dir');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.entries.map((item) => item.relPath).join('\n'));
      toast.success(t('common.action.copied'));
    } catch (error) {
      toast.error(formatError(error).message);
    }
  };
  return (
    <div class="project-tree-batch">
      <span>{t('desktop.projects.navBatchSelected', { count: props.entries.length })}</span>
      <Show when={dirs().length}>
        <button
          type="button"
          class="icon-button"
          title={t('desktop.projects.navScope')}
          aria-label={t('desktop.projects.navScope')}
          onClick={() => props.onScope(dirs().map((dir) => dir.relPath))}
        >
          <Icon name="search" size="xs" />
        </button>
      </Show>
      <button
        type="button"
        class="icon-button"
        title={t('desktop.projects.copyRelPath')}
        aria-label={t('desktop.projects.copyRelPath')}
        onClick={() => void copy()}
      >
        <Icon name="copy" size="xs" />
      </button>
      <Show when={props.onQuote}>
        <button
          type="button"
          class="icon-button"
          title={t('desktop.projects.mentionInChat')}
          aria-label={t('desktop.projects.mentionInChat')}
          onClick={() => {
            props.onQuote?.(props.entries.map(({ kind, relPath }) => ({ kind, relPath })));
            props.onClear();
          }}
        >
          <Icon name="chat" size="xs" />
        </button>
      </Show>
      <Show when={props.canMove}>
        <button
          type="button"
          class="icon-button"
          title={t('desktop.projects.moveFile')}
          aria-label={t('desktop.projects.moveFile')}
          onClick={props.onMove}
        >
          <Icon name="folder" size="xs" />
        </button>
      </Show>
      <button
        type="button"
        class="icon-button"
        title={t('desktop.projects.navClear')}
        aria-label={t('desktop.projects.navClear')}
        onClick={props.onClear}
      >
        <Icon name="close" size="xs" />
      </button>
    </div>
  );
}
