import { getFileVisualKind } from '@tidehand/composer-kit';
import { createSignal, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { fileVisualToDesktopIcon } from '../../../shared/icons/web-brand-icons';
import { Icon } from '../../../ui/icons';
import {
  COMPOSER_FILE_DRAG_MIME,
  encodeComposerFileDrag,
  formatFileBytes,
  formatFileTimestamp,
  formatFullFileTimestamp,
  renameSelectionRange,
  splitDisplayPath,
  type WorkspaceFileSort,
  type WorkspaceTreeEntry,
} from './file-format';

function hasExternalFileTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  const types = [...dataTransfer.types];
  if (types.includes(COMPOSER_FILE_DRAG_MIME)) return false;
  return types.includes('Files');
}

export function WorkspaceFileRow(props: {
  entry: WorkspaceTreeEntry;
  depth: number;
  expanded: boolean;
  loading: boolean;
  selected: boolean;
  menuOpen: boolean;
  searchMode: boolean;
  sortBy: WorkspaceFileSort;
  canMention: boolean;
  canDropExternal: boolean;
  onToggleFolder: (entry: WorkspaceTreeEntry) => void;
  onSelect: (entry: WorkspaceTreeEntry) => void;
  onOpenFile: (entry: WorkspaceTreeEntry) => void;
  onInsertMention: (entry: WorkspaceTreeEntry) => void;
  onOpenMenu: (entry: WorkspaceTreeEntry, anchorEl: HTMLElement) => void;
  onContextMenu: (entry: WorkspaceTreeEntry, point: { x: number; y: number }) => void;
  onDropExternalFiles: (targetDirDisplayPath: string, files: File[]) => void;
}) {
  const { t, language } = usePreferences();
  const [dropActive, setDropActive] = createSignal(false);
  const isDir = () => props.entry.kind === 'directory';
  const fileKind = () => (isDir() ? undefined : getFileVisualKind({ name: props.entry.name }));
  const iconName = () => (isDir() ? 'folder' : fileVisualToDesktopIcon(fileKind()!));
  const pathParts = () => splitDisplayPath(props.entry.displayPath);

  const restMeta = () => {
    if (props.sortBy === 'modified') {
      return formatFileTimestamp(props.entry.mtimeMs, language(), t('common.time.yesterday'));
    }
    if (!isDir()) {
      return formatFileBytes(props.entry.size);
    }
    return '';
  };

  const tooltipText = () => {
    const parts: string[] = [props.entry.displayPath];
    if (!isDir()) parts.push(formatFileBytes(props.entry.size));
    const fullTime = formatFullFileTimestamp(props.entry.mtimeMs, language());
    if (fullTime) parts.push(fullTime);
    if (props.entry.writable === false) parts.push(t('common.state.readOnly'));
    return parts.join(' · ');
  };

  function handlePrimaryClick() {
    props.onSelect(props.entry);
    if (isDir()) {
      props.onToggleFolder(props.entry);
    } else {
      props.onOpenFile(props.entry);
    }
  }

  function handleDragStart(event: DragEvent) {
    if (!event.dataTransfer) return;
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData(
      COMPOSER_FILE_DRAG_MIME,
      encodeComposerFileDrag({
        kind: isDir() ? 'dir' : 'file',
        relPath: props.entry.displayPath,
        name: props.entry.name,
      }),
    );
    event.dataTransfer.setData('text/plain', props.entry.displayPath);
  }

  function handleDragOver(event: DragEvent) {
    if (!isDir() || !props.canDropExternal || props.entry.writable === false) return;
    if (!hasExternalFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    setDropActive(true);
  }

  function handleDragLeave(event: DragEvent) {
    if (!dropActive()) return;
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget as HTMLElement).contains(related)) return;
    setDropActive(false);
  }

  function handleDrop(event: DragEvent) {
    if (!isDir() || !props.canDropExternal || props.entry.writable === false) return;
    if (!hasExternalFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropActive(false);
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) {
      props.onDropExternalFiles(props.entry.displayPath, files);
    }
  }

  const indentPx = () => (props.searchMode ? 8 : 8 + props.depth * 14);

  return (
    <li
      class={[
        'workspace-tree-item',
        {
          'is-dir': isDir(),
          'is-selected': props.selected,
          'is-menu-open': props.menuOpen,
          'is-search-row': props.searchMode && Boolean(pathParts().parent),
          'is-drop-target': dropActive(),
        },
      ]}
      data-relpath={props.entry.displayPath}
      draggable="true"
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onSelect(props.entry);
        props.onContextMenu(props.entry, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        class="workspace-tree-row-main"
        style={{ 'padding-left': `${indentPx()}px` }}
        title={tooltipText()}
        aria-expanded={isDir() && !props.searchMode ? (props.expanded ? 'true' : 'false') : undefined}
        onClick={handlePrimaryClick}
      >
        <Show when={!props.searchMode} fallback={null}>
          <span class={['workspace-tree-chevron', { 'is-expanded': props.expanded, 'is-hidden': !isDir() }]}>
            <Show when={isDir()}>
              <Show when={!props.loading} fallback={<span class="workspace-tree-spinner" aria-hidden="true" />}>
                <Icon name="next" size="xs" />
              </Show>
            </Show>
          </span>
        </Show>
        <span class={['workspace-tree-icon', isDir() ? 'is-dir' : `is-kind-${fileKind() ?? 'file'}`]}>
          <Icon name={iconName()} size="sm" />
        </span>
        <span class="workspace-tree-copy">
          <span class="workspace-tree-name">{props.entry.name}</span>
          <Show when={props.searchMode && pathParts().parent}>
            <span class="workspace-tree-parent muted">{pathParts().parent}</span>
          </Show>
        </span>
      </button>

      <div class="workspace-tree-tail">
        <Show when={restMeta()}>
          <span class="workspace-tree-meta muted">{restMeta()}</span>
        </Show>
        <div class="workspace-tree-actions">
          <Show when={props.canMention}>
            <button
              type="button"
              class="workspace-tree-action-btn"
              title={t('desktop.bots.filesInsertMention')}
              aria-label={t('desktop.bots.filesInsertMention')}
              onClick={(event) => {
                event.stopPropagation();
                props.onInsertMention(props.entry);
              }}
            >
              <span class="workspace-file-at-glyph" aria-hidden="true">
                @
              </span>
            </button>
          </Show>
          <button
            type="button"
            class="workspace-tree-action-btn"
            aria-haspopup="menu"
            aria-expanded={props.menuOpen ? 'true' : 'false'}
            aria-label={t('desktop.bots.filesRowMoreActions')}
            title={t('desktop.bots.filesRowMoreActions')}
            onClick={(event) => {
              event.stopPropagation();
              props.onSelect(props.entry);
              props.onOpenMenu(props.entry, event.currentTarget);
            }}
          >
            <Icon name="more" size="xs" />
          </button>
        </div>
      </div>
    </li>
  );
}

/**
 * Inline name editor row used for both creating a new file/folder and renaming an existing entry.
 * Selects only the basename stem when renaming files, commits on Enter/blur, cancels on Escape.
 */
export function WorkspaceInlineNameRow(props: {
  kind: 'file' | 'directory';
  depth: number;
  initialValue?: string;
  placeholder?: string;
  cancelWhenUnchanged?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = createSignal(props.initialValue ?? '');
  let inputEl: HTMLInputElement | undefined;
  let settled = false;

  function bindInput(el: HTMLInputElement) {
    inputEl = el;
    queueMicrotask(() => {
      el.focus();
      const initial = props.initialValue ?? '';
      if (initial) {
        const [start, end] = renameSelectionRange(initial, props.kind);
        el.setSelectionRange(start, end);
      }
    });
  }

  function commit() {
    if (settled) return;
    settled = true;
    const trimmed = (inputEl?.value ?? value()).trim();
    if (!trimmed || (props.cancelWhenUnchanged && trimmed === (props.initialValue ?? ''))) {
      props.onCancel();
      return;
    }
    props.onSubmit(trimmed);
  }

  function cancel() {
    if (settled) return;
    settled = true;
    props.onCancel();
  }

  return (
    <li class="workspace-tree-item is-inline-edit" style={{ 'padding-left': `${8 + props.depth * 14}px` }}>
      <span class="workspace-tree-chevron is-hidden" aria-hidden="true" />
      <span class={['workspace-tree-icon', props.kind === 'directory' ? 'is-dir' : 'is-kind-file']}>
        <Icon name={props.kind === 'directory' ? 'folder' : 'file'} size="sm" />
      </span>
      <input
        ref={bindInput}
        type="text"
        class="workspace-tree-inline-input"
        value={value()}
        placeholder={props.placeholder}
        spellcheck={false}
        onInput={(event) => setValue(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancel();
          }
        }}
        onBlur={commit}
      />
    </li>
  );
}
