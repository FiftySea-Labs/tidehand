import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { COMPOSER_FILE_DRAG_MIME, encodeComposerFileDrag } from '../bots/files/file-format';
import type { ProjectFileEntry } from './live-types';
import { isInside, parentDir } from './project-entry-navigation';
import { type createProjectTree, INTERNAL_DRAG_MIME } from './project-tree';
import { iconForProjectEntry, type ProjectEntryMenuTarget, ProjectTreeRows } from './ProjectTreeRows';

function parentFolderHint(relPath: string): string | undefined {
  const slashIdx = relPath.lastIndexOf('/');
  if (slashIdx <= 0) return undefined;
  return relPath.slice(0, slashIdx).split('/').pop() || undefined;
}

function makePinnedDirEntry(relPath: string, aiReadOnly: boolean): ProjectFileEntry {
  const name = relPath.split('/').pop() || relPath;
  return {
    name,
    relPath,
    kind: 'dir',
    ext: '',
    size: 0,
    mtimeMs: 0,
    tier: 'view_only',
    editable: false,
    aiReadOnly,
  };
}

export function ProjectPinnedSection(props: {
  pinnedDirs: readonly string[];
  pinnedFiles: readonly ProjectFileEntry[];
  immutableDirs?: readonly string[];
  tree: ReturnType<typeof createProjectTree>;
  filtered: boolean;
  canWrite: boolean;
  canManage?: boolean;
  selectedPath?: string;
  menuPath?: string;
  dropTarget: string | null;
  onDropTarget: (dir: string | null) => void;
  onDrop: (e: DragEvent, dir: string) => void;
  onOpen: (entry: ProjectFileEntry) => void;
  onMenu: (target?: ProjectEntryMenuTarget) => void;
}) {
  const { t } = usePreferences();
  const [sectionOpen, setSectionOpen] = createSignal(true);

  const totalCount = createMemo(() => props.pinnedDirs.length + props.pinnedFiles.length);

  createEffect(
    () => props.pinnedDirs,
    (dirs) => {
      props.tree.syncPinnedRoots(dirs);
    },
  );

  function resolveDirAiReadOnly(dirPath: string): boolean {
    if (props.immutableDirs?.some((imm) => Boolean(imm) && isInside(dirPath, imm))) {
      return true;
    }
    if (props.tree.listing(dirPath)?.data?.aiReadOnlyDir) {
      return true;
    }
    const parentListing = props.tree.listing(parentDir(dirPath))?.data;
    if (parentListing?.aiReadOnlyDir) return true;
    return Boolean(parentListing?.entries?.find((e) => e.relPath === dirPath)?.aiReadOnly);
  }

  return (
    <Show when={totalCount() > 0}>
      <div class="project-rail-pinned-group">
        <button
          type="button"
          class="project-rail-section-toggle"
          aria-expanded={sectionOpen() ? 'true' : 'false'}
          onClick={() => setSectionOpen((v) => !v)}
        >
          <span class={['project-rail-section-chevron', { 'is-expanded': sectionOpen() }]}>
            <Icon name="next" size="xs" />
          </span>
          <span>{t('desktop.projects.pinnedSectionCount', { count: totalCount() })}</span>
        </button>

        <Collapse open={sectionOpen()}>
          <div class="project-rail-pinned-list" role="group">
            <For each={props.pinnedDirs}>
              {(dirPath) => {
                const isAiReadOnly = createMemo(() => resolveDirAiReadOnly(dirPath));
                const dirEntry = createMemo(() => makePinnedDirEntry(dirPath, isAiReadOnly()));
                const isExpanded = createMemo(() => props.tree.isPinnedExpanded(dirPath));
                const isSelected = () => props.selectedPath === dirPath;
                const isDropTarget = () => props.dropTarget === dirPath;
                const isMenuOpen = () => props.menuPath === `pinned:${dirPath}`;
                const parentHint = () => parentFolderHint(dirPath);

                return (
                  <>
                    <div
                      class={[
                        'project-tree-row',
                        'is-dir',
                        {
                          'is-selected': isSelected(),
                          'is-drop-target': isDropTarget(),
                          'is-menu-open': isMenuOpen(),
                        },
                      ]}
                      style={{ 'padding-left': '6px' }}
                      role="treeitem"
                      aria-selected={isSelected() ? 'true' : 'false'}
                      aria-expanded={isExpanded() ? 'true' : 'false'}
                      data-project-pinned-entry={dirPath}
                      title={dirPath}
                      tabindex={0}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget || e.isComposing) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          props.tree.togglePinned(dirPath);
                        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                          e.preventDefault();
                          if (isExpanded() !== (e.key === 'ArrowRight')) props.tree.togglePinned(dirPath);
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        props.onMenu({
                          entry: dirEntry(),
                          anchorPoint: { x: e.clientX, y: e.clientY },
                          fromPinned: true,
                        });
                      }}
                      onDragOver={(e) => {
                        if (!props.canWrite) return;
                        e.preventDefault();
                        e.stopPropagation();
                        props.onDropTarget(dirPath);
                      }}
                      onDragLeave={() => {
                        if (props.dropTarget === dirPath) props.onDropTarget(null);
                      }}
                      onDrop={(e) => void props.onDrop(e, dirPath)}
                      onClick={(e) => {
                        if (e.altKey) {
                          props.onOpen(dirEntry());
                          return;
                        }
                        props.tree.togglePinned(dirPath);
                      }}
                    >
                      <button
                        type="button"
                        class={['project-tree-toggle', { 'is-expanded': isExpanded() }]}
                        aria-expanded={isExpanded() ? 'true' : 'false'}
                        aria-label={t(
                          isExpanded() ? 'desktop.projects.collapseFolder' : 'desktop.projects.expandFolder',
                          { name: dirEntry().name },
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.tree.togglePinned(dirPath);
                        }}
                      >
                        <Icon name="next" size="xs" />
                      </button>
                      <Icon name="folder" size="sm" />
                      <span class="project-tree-name">{dirEntry().name}</span>
                      <Show when={isAiReadOnly()}>
                        <span class="project-tree-tag" title={t('desktop.projects.aiReadOnlyBadge')}>
                          <Icon name="shield" size="xs" />
                        </span>
                      </Show>
                      <Show when={parentHint()}>
                        <span class="project-tree-tag">{parentHint()}</span>
                      </Show>
                      <button
                        type="button"
                        class="project-tree-more"
                        aria-expanded={isMenuOpen() ? 'true' : 'false'}
                        aria-haspopup="menu"
                        aria-label={t('desktop.projects.entryActions', { name: dirEntry().name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          const trigger = e.currentTarget;
                          props.onMenu(
                            isMenuOpen() ? undefined : { entry: dirEntry(), anchorEl: trigger, fromPinned: true },
                          );
                        }}
                      >
                        <Icon name="more" size="xs" />
                      </button>
                    </div>
                    <Collapse open={isExpanded()}>
                      <div class="project-tree-children" style={{ '--tree-guide-x': '16px' }}>
                        <ProjectTreeRows
                          tree={props.tree}
                          filtered={props.filtered}
                          canWrite={props.canWrite}
                          canManage={props.canManage}
                          selectedPath={props.selectedPath}
                          menuPath={props.menuPath}
                          dropTarget={props.dropTarget}
                          rootDir={dirPath}
                          initialDepth={1}
                          fromPinned={true}
                          isDirExpanded={props.tree.isPinnedExpanded}
                          onToggleDir={props.tree.togglePinned}
                          onDropTarget={props.onDropTarget}
                          onDrop={props.onDrop}
                          onOpen={props.onOpen}
                          onMenu={props.onMenu}
                        />
                      </div>
                    </Collapse>
                  </>
                );
              }}
            </For>

            <For each={props.pinnedFiles} keyed={(entry) => entry.relPath}>
              {(item) => {
                const relPath = () => item().relPath;
                const isSelected = () => props.selectedPath === relPath();
                const isMenuOpen = () => props.menuPath === `pinned:${relPath()}`;
                const parentHint = () => parentFolderHint(relPath());

                return (
                  <div
                    class={['project-tree-row', { 'is-selected': isSelected(), 'is-menu-open': isMenuOpen() }]}
                    style={{ 'padding-left': '6px' }}
                    role="treeitem"
                    aria-selected={isSelected() ? 'true' : 'false'}
                    data-project-pinned-entry={relPath()}
                    title={relPath()}
                    tabindex={0}
                    draggable={props.canWrite && (props.canManage !== false || !item().aiReadOnly) ? 'true' : 'false'}
                    onDragStart={(e) => {
                      e.dataTransfer?.setData(INTERNAL_DRAG_MIME, JSON.stringify({ relPath: relPath(), kind: 'file' }));
                      e.dataTransfer?.setData(
                        COMPOSER_FILE_DRAG_MIME,
                        encodeComposerFileDrag({
                          kind: 'file',
                          relPath: relPath(),
                          name: item().name,
                        }),
                      );
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || e.isComposing) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        props.onOpen({ ...item(), pinned: true });
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      props.onMenu({
                        entry: { ...item(), pinned: true },
                        anchorPoint: { x: e.clientX, y: e.clientY },
                        fromPinned: true,
                      });
                    }}
                    onClick={() => props.onOpen({ ...item(), pinned: true })}
                  >
                    <span class="project-tree-spacer" />
                    <Icon name={iconForProjectEntry(item())} size="sm" />
                    <span class="project-tree-name">{item().name}</span>
                    <Show when={item().aiReadOnly}>
                      <span class="project-tree-tag" title={t('desktop.projects.aiReadOnlyBadge')}>
                        <Icon name="shield" size="xs" />
                      </span>
                    </Show>
                    <Show when={parentHint()}>
                      <span class="project-tree-tag">{parentHint()}</span>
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
                          isMenuOpen()
                            ? undefined
                            : { entry: { ...item(), pinned: true }, anchorEl: trigger, fromPinned: true },
                        );
                      }}
                    >
                      <Icon name="more" size="xs" />
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Collapse>
      </div>
    </Show>
  );
}
