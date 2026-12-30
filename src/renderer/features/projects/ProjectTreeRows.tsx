import { createMemo, For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { usePreferences } from '../../i18n/preferences';
import type { AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Collapse } from '../../ui/Collapse';
import { Icon, type IconName } from '../../ui/icons';
import { SkeletonRows } from '../../ui/motion/Skeleton';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { ProjectFileEntry } from './live-types';
import { type createProjectTree, INTERNAL_DRAG_MIME } from './project-tree';
import type { createTreeSelection } from './ProjectTreeSelection';

function iconForEntry(entry: ProjectFileEntry): IconName {
  if (entry.kind === 'dir') return 'folder';
  if (entry.ext === '.pdf') return 'filePdf';
  if (entry.ext === '.csv' || entry.ext === '.tsv' || entry.ext === '.xlsx') return 'fileSheet';
  if (entry.ext === '.png' || entry.ext === '.jpg' || entry.ext === '.jpeg' || entry.ext === '.webp') return 'image';
  if (
    entry.ext === '.mp3' ||
    entry.ext === '.wav' ||
    entry.ext === '.m4a' ||
    entry.ext === '.ogg' ||
    entry.ext === '.opus' ||
    entry.ext === '.flac' ||
    entry.ext === '.aac'
  ) {
    return 'fileAudio';
  }
  if (entry.ext === '.zip' || entry.ext === '.tar' || entry.ext === '.gz') return 'fileArchive';
  if (
    entry.ext === '.ts' ||
    entry.ext === '.tsx' ||
    entry.ext === '.js' ||
    entry.ext === '.py' ||
    entry.ext === '.json'
  ) {
    return 'fileCode';
  }
  return 'file';
}

export function ProjectTreeRows(props: {
  tree: ReturnType<typeof createProjectTree>;
  filtered: boolean;
  multi: ReturnType<typeof createTreeSelection>;
  canWrite: boolean;
  canManage?: boolean;
  selectedPath?: string;
  menuPath?: string;
  dropTarget: string | null;
  onDropTarget: (dir: string | null) => void;
  onDrop: (e: DragEvent, dir: string) => void;
  onOpen: (entry: ProjectFileEntry) => void;
  onMenu: (target?: { entry: ProjectFileEntry; anchorEl?: HTMLElement; anchorPoint?: AnchorPoint }) => void;
}) {
  const { t } = usePreferences();
  function renderTreeRows(dir: string): JSX.Element {
    const state = () => props.tree.listing(dir);
    const entries = createMemo(() => state()?.data?.entries);
    return (
      <>
        <Show when={state()?.loading && !entries()}>
          <SkeletonRows count={dir ? 1 : 3} />
        </Show>
        <Show when={state()?.failed && !entries()}>
          <button type="button" class="project-tree-retry" onClick={() => props.tree.retry(dir)}>
            <Icon name="refresh" size="xs" />
            {t('desktop.projects.retryFolder')}
          </button>
        </Show>
        <Show when={entries()?.length === 0}>
          <div class="project-tree-empty">
            {t(props.filtered ? 'desktop.projects.noFilteredFiles' : 'desktop.projects.emptyFolder')}
          </div>
        </Show>
        <For each={entries()} keyed={(entry) => entry.kind + ':' + entry.relPath}>
          {(item) => {
            // The keyed row fixes both values for its lifetime. A directory mtime
            // change must not reconstruct the recursive children expression.
            const { relPath, kind } = untrack(item);
            const isExpanded = createMemo(() => kind === 'dir' && !!props.tree.listing(relPath));
            const isSelected = () =>
              props.multi.paths().size ? props.multi.paths().has(relPath) : props.selectedPath === relPath;
            const isDropTarget = () => kind === 'dir' && props.dropTarget === relPath;
            const isMenuOpen = () => props.menuPath === relPath;
            return (
              <>
                <div
                  class={[
                    'project-tree-row',
                    { 'is-selected': isSelected(), 'is-drop-target': isDropTarget(), 'is-menu-open': isMenuOpen() },
                  ]}
                  data-project-entry={relPath}
                  title={relPath}
                  tabindex={0}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || e.isComposing) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.currentTarget.click();
                    } else if (kind === 'dir' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                      e.preventDefault();
                      if (isExpanded() !== (e.key === 'ArrowRight')) props.tree.toggle(relPath);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    props.onMenu({ entry: item(), anchorPoint: { x: e.clientX, y: e.clientY } });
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
                    if (props.multi.onClick(item(), e)) return;
                    props.onOpen(item());
                  }}
                >
                  <Show
                    when={kind === 'dir'}
                    fallback={
                      <>
                        <span class="project-tree-spacer" />
                        <Icon name={iconForEntry(item())} size="sm" />
                      </>
                    }
                  >
                    <button
                      type="button"
                      class="project-tree-toggle"
                      aria-expanded={isExpanded() ? 'true' : 'false'}
                      aria-label={t(
                        isExpanded() ? 'desktop.projects.collapseFolder' : 'desktop.projects.expandFolder',
                        { name: item().name },
                      )}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.tree.toggle(relPath);
                      }}
                    >
                      <Icon name={isExpanded() ? 'down' : 'next'} size="xs" />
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
                      props.onMenu(isMenuOpen() ? undefined : { entry: item(), anchorEl: trigger });
                    }}
                  >
                    <Icon name="more" size="xs" />
                  </button>
                </div>
                <Show when={kind === 'dir'}>
                  <Collapse open={isExpanded()}>
                    <div class="project-tree-children">{renderTreeRows(relPath)}</div>
                  </Collapse>
                </Show>
              </>
            );
          }}
        </For>
      </>
    );
  }
  return renderTreeRows('');
}
