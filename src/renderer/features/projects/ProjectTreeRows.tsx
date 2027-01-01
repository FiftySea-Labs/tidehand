import { getFileVisualKind } from '@tidehand/composer-kit';
import { createMemo, For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { usePreferences } from '../../i18n/preferences';
import { fileVisualToDesktopIcon } from '../../shared/icons/web-brand-icons';
import type { AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Collapse } from '../../ui/Collapse';
import { Icon, type IconName } from '../../ui/icons';
import { SkeletonRows } from '../../ui/motion/Skeleton';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { ProjectFileEntry } from './live-types';
import { type createProjectTree, INTERNAL_DRAG_MIME } from './project-tree';
import type { createTreeSelection } from './ProjectTreeSelection';

export function iconForProjectEntry(entry: ProjectFileEntry): IconName {
  if (entry.kind === 'dir') return 'folder';
  return fileVisualToDesktopIcon(getFileVisualKind({ name: entry.name }));
}

export interface ProjectEntryMenuTarget {
  entry: ProjectFileEntry;
  anchorEl?: HTMLElement;
  anchorPoint?: AnchorPoint;
  fromPinned?: boolean;
}

export function ProjectTreeRows(props: {
  tree: ReturnType<typeof createProjectTree>;
  filtered: boolean;
  multi?: ReturnType<typeof createTreeSelection>;
  canWrite: boolean;
  canManage?: boolean;
  selectedPath?: string;
  menuPath?: string;
  dropTarget: string | null;
  rootDir?: string;
  initialDepth?: number;
  fromPinned?: boolean;
  isDirExpanded?: (relPath: string) => boolean;
  onToggleDir?: (relPath: string) => void;
  onDropTarget: (dir: string | null) => void;
  onDrop: (e: DragEvent, dir: string) => void;
  onOpen: (entry: ProjectFileEntry) => void;
  onMenu: (target?: ProjectEntryMenuTarget) => void;
}) {
  const { t } = usePreferences();
  const checkExpanded = (relPath: string) =>
    props.isDirExpanded ? props.isDirExpanded(relPath) : props.tree.isMainExpanded(relPath);
  const toggleDir = (relPath: string) => (props.onToggleDir ? props.onToggleDir(relPath) : props.tree.toggle(relPath));

  function renderTreeRows(dir: string, depth: number): JSX.Element {
    const state = () => props.tree.listing(dir);
    const entries = createMemo(() => state()?.data?.entries);
    const indentPx = () => 6 + depth * 14;
    return (
      <>
        <Show when={state()?.loading && !entries()}>
          <SkeletonRows count={dir ? 1 : 3} />
        </Show>
        <Show when={state()?.failed && !entries()}>
          <button
            type="button"
            class="project-tree-retry"
            style={{ 'padding-left': `${indentPx() + 6}px` }}
            onClick={() => props.tree.retry(dir)}
          >
            <Icon name="refresh" size="xs" />
            {t('desktop.projects.retryFolder')}
          </button>
        </Show>
        <Show when={entries()?.length === 0}>
          <div class="project-tree-empty" style={{ 'padding-left': `${indentPx() + 20}px` }}>
            {t(props.filtered ? 'desktop.projects.noFilteredFiles' : 'desktop.projects.emptyFolder')}
          </div>
        </Show>
        <For each={entries()} keyed={(entry) => entry.kind + ':' + entry.relPath}>
          {(item) => {
            // The keyed row fixes both values for its lifetime. A directory mtime
            // change must not reconstruct the recursive children expression.
            const { relPath, kind } = untrack(item);
            const isExpanded = createMemo(() => kind === 'dir' && checkExpanded(relPath));
            const isSelected = () =>
              props.multi?.paths().size ? props.multi.paths().has(relPath) : props.selectedPath === relPath;
            const isDropTarget = () => kind === 'dir' && props.dropTarget === relPath;
            const isMenuOpen = () => props.menuPath === `${props.fromPinned ? 'pinned:' : ''}${relPath}`;
            return (
              <>
                <div
                  class={[
                    'project-tree-row',
                    {
                      'is-dir': kind === 'dir',
                      'is-selected': isSelected(),
                      'is-drop-target': isDropTarget(),
                      'is-menu-open': isMenuOpen(),
                    },
                  ]}
                  style={{ 'padding-left': `${indentPx()}px` }}
                  role="treeitem"
                  aria-selected={isSelected() ? 'true' : 'false'}
                  aria-expanded={kind === 'dir' ? (isExpanded() ? 'true' : 'false') : undefined}
                  data-project-entry={!props.fromPinned ? relPath : undefined}
                  data-project-pinned-entry={props.fromPinned ? relPath : undefined}
                  title={relPath}
                  tabindex={0}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || e.isComposing) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.currentTarget.click();
                    } else if (kind === 'dir' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                      e.preventDefault();
                      if (isExpanded() !== (e.key === 'ArrowRight')) toggleDir(relPath);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    props.onMenu({
                      entry: item(),
                      anchorPoint: { x: e.clientX, y: e.clientY },
                      fromPinned: props.fromPinned,
                    });
                  }}
                  draggable={props.canWrite && (props.canManage !== false || !item().aiReadOnly) ? 'true' : 'false'}
                  onDragStart={(e) => {
                    e.dataTransfer?.setData(INTERNAL_DRAG_MIME, JSON.stringify({ relPath, kind }));
                    e.dataTransfer?.setData(
                      COMPOSER_FILE_DRAG_MIME,
                      encodeComposerFileDrag({
                        kind,
                        relPath,
                        name: item().name,
                      }),
                    );
                  }}
                  onDragOver={(e) => {
                    if (kind !== 'dir' || !props.canWrite) return;
                    e.preventDefault();
                    e.stopPropagation();
                    props.onDropTarget(relPath);
                  }}
                  onDragLeave={() => {
                    if (props.dropTarget === relPath) props.onDropTarget(null);
                  }}
                  onDrop={(e) => {
                    if (kind !== 'dir') return;
                    void props.onDrop(e, relPath);
                  }}
                  onClick={(e) => {
                    if (props.multi?.onClick(item(), e)) return;
                    if (kind === 'dir') {
                      if (e.altKey) {
                        props.onOpen(item());
                      } else {
                        toggleDir(relPath);
                      }
                      return;
                    }
                    props.onOpen(item());
                  }}
                >
                  <Show
                    when={kind === 'dir'}
                    fallback={
                      <>
                        <span class="project-tree-spacer" />
                        <Icon name={iconForProjectEntry(item())} size="sm" />
                      </>
                    }
                  >
                    <button
                      type="button"
                      class={['project-tree-toggle', { 'is-expanded': isExpanded() }]}
                      aria-expanded={isExpanded() ? 'true' : 'false'}
                      aria-label={t(
                        isExpanded() ? 'desktop.projects.collapseFolder' : 'desktop.projects.expandFolder',
                        { name: item().name },
                      )}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleDir(relPath);
                      }}
                    >
                      <Icon name="next" size="xs" />
                    </button>
                    <Icon name="folder" size="sm" />
                  </Show>
                  <span class="project-tree-name">{item().name}</span>
                  <Show when={item().aiReadOnly}>
                    <span class="project-tree-tag" title={t('desktop.projects.aiReadOnlyBadge')}>
                      <Icon name="shield" size="xs" />
                    </span>
                  </Show>
                  <Show when={item().hasCompanionNotes}>
                    <span class="project-tree-tag">{t('desktop.projects.hasNotesBadge')}</span>
                  </Show>
                  <button
                    type="button"
                    class="project-tree-more"
                    aria-expanded={isMenuOpen() ? 'true' : 'false'}
                    aria-haspopup="menu"
                    aria-label={t('desktop.projects.entryActions', { name: item().name })}
                    onClick={(e) => {
                      e.stopPropagation();
                      const trigger = e.currentTarget;
                      props.onMenu(
                        isMenuOpen() ? undefined : { entry: item(), anchorEl: trigger, fromPinned: props.fromPinned },
                      );
                    }}
                  >
                    <Icon name="more" size="xs" />
                  </button>
                </div>
                <Show when={kind === 'dir'}>
                  <Collapse open={isExpanded()}>
                    <div class="project-tree-children" style={{ '--tree-guide-x': `${indentPx() + 10}px` }}>
                      {renderTreeRows(relPath, depth + 1)}
                    </div>
                  </Collapse>
                </Show>
              </>
            );
          }}
        </For>
      </>
    );
  }
  return renderTreeRows(props.rootDir ?? '', props.initialDepth ?? 0);
}
