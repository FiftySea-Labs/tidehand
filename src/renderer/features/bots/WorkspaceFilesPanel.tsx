import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';
import {
  COMPOSER_FILE_DRAG_MIME,
  resolveFileTreeRowPitch,
  validateEntryNameClient,
  type WorkspaceFileSort,
  type WorkspaceMentionPayload,
  type WorkspaceTreeEntry,
} from './files/file-format';
import { type FlattenedTreeRow, useWorkspaceFileTree } from './files/useWorkspaceFileTree';
import { WorkspaceFilePreviewModal } from './files/WorkspaceFilePreviewModal';
import { WorkspaceFileRow, WorkspaceInlineNameRow } from './files/WorkspaceFileRow';
import { type SessionWorktreeInfo, WorktreeFooterBar } from './files/WorktreeFooterBar';

type RowMenuState = {
  entry: WorkspaceTreeEntry;
  anchorEl?: HTMLElement;
  anchorPoint?: AnchorPoint;
};

const ROW_WINDOW_THRESHOLD = 150;
const ROW_OVERSCAN = 20;

function extractLocalFilePaths(files: File[]): string[] {
  const resolver = typeof window !== 'undefined' ? window.tidehand?.getPathForFile : undefined;
  const out: string[] = [];
  for (const file of files) {
    const resolved = resolver?.(file) || (file as File & { path?: string }).path || '';
    if (resolved) out.push(resolved);
  }
  return out;
}

/**
 * Full-height workspace file tree browser, unified multi-format preview/light editor,
 * inline file management (create/rename/move-to-trash), `@` mention integration, and
 * auto-hiding Git worktree dock embedded in the BOT Inspector.
 */
export function WorkspaceFilesPanel(props: {
  botId: string;
  workspacePath?: string;
  sessionId?: string;
  archived?: boolean;
  onInsertFileMention?: (ref: WorkspaceMentionPayload) => void;
}) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const [previewEntry, setPreviewEntry] = createSignal<WorkspaceTreeEntry>();
  const [trashTarget, setTrashTarget] = createSignal<WorkspaceTreeEntry>();
  const [trashBusy, setTrashBusy] = createSignal(false);
  const [sortMenuOpen, setSortMenuOpen] = createSignal(false);
  const [toolbarMenuOpen, setToolbarMenuOpen] = createSignal(false);
  const [rowMenu, setRowMenu] = createSignal<RowMenuState>();
  const [rootDropActive, setRootDropActive] = createSignal(false);
  const [wtBusy, setWtBusy] = createSignal(false);
  const [wtError, setWtError] = createSignal<unknown>();
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(600);
  const [viewportEl, setViewportEl] = createSignal<HTMLDivElement>();

  let sortBtnRef: HTMLButtonElement | undefined;
  let moreBtnRef: HTMLButtonElement | undefined;
  let scrollRafId: number | undefined;

  onCleanup(() => {
    if (scrollRafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = undefined;
    }
  });

  const tree = useWorkspaceFileTree({
    botId: () => props.botId,
    workspacePath: () => props.workspacePath,
    sessionId: () => props.sessionId,
  });

  const worktrees = createHostQuery<SessionWorktreeInfo[]>(
    'worktrees.list',
    () => (!remote.isRemote() && props.workspacePath ? { workspacePath: props.workspacePath } : undefined),
    false,
  );

  const canWrite = () => !props.archived && !remote.isRemote() && tree.canWriteWorkspace();
  const canMention = () => !props.archived && typeof props.onInsertFileMention === 'function';

  // Track viewport height for lightweight virtualization on large directories (>150 rows).
  createEffect(
    () => viewportEl(),
    (el) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      setViewportHeight(el.clientHeight || 600);
      const ro = new ResizeObserver(() => setViewportHeight(el.clientHeight || 600));
      ro.observe(el);
      return () => ro.disconnect();
    },
  );

  const shouldWindow = createMemo(() => !tree.isSearching() && tree.flattenedRows().length > ROW_WINDOW_THRESHOLD);

  createEffect(
    () => shouldWindow(),
    (active) => {
      if (!active) setScrollTop(0);
    },
  );

  const windowedSlice = createMemo(() => {
    const all = tree.flattenedRows();
    if (!shouldWindow()) {
      return { rows: all, padTop: 0, padBottom: 0 };
    }
    const pitch = resolveFileTreeRowPitch();
    const startIdx = Math.max(0, Math.floor(scrollTop() / pitch) - ROW_OVERSCAN);
    const visibleCount = Math.ceil(viewportHeight() / pitch) + ROW_OVERSCAN * 2;
    const endIdx = Math.min(all.length, startIdx + visibleCount);
    let slice = all.slice(startIdx, endIdx);

    // Keep active inline edit/create row mounted even if scrolled slightly out of range.
    const renaming = tree.renamingPath();
    const pending = tree.pendingCreate();
    if (renaming || pending) {
      const pinnedIdx = all.findIndex((row) =>
        row.kind === 'pending_create' ? Boolean(pending) : row.kind === 'entry' && renaming === row.entry.displayPath,
      );
      if (pinnedIdx >= 0 && (pinnedIdx < startIdx || pinnedIdx >= endIdx)) {
        slice = [all[pinnedIdx]!, ...slice];
      }
    }
    return {
      rows: slice,
      padTop: startIdx * pitch,
      padBottom: Math.max(0, (all.length - endIdx) * pitch),
    };
  });

  async function createWorktree() {
    if (!props.workspacePath || props.archived) return;
    setWtBusy(true);
    setWtError(undefined);
    try {
      const slug = props.sessionId || `bot-${props.botId.slice(0, 8)}-${Date.now().toString(36).slice(-4)}`;
      await invoke('worktrees.create', { workspacePath: props.workspacePath, sessionId: slug });
      worktrees.refresh();
    } catch (err) {
      setWtError(err);
      toast.error(formatError(err).message);
    } finally {
      setWtBusy(false);
    }
  }

  async function removeWorktree(item: SessionWorktreeInfo) {
    if (!props.workspacePath) return;
    setWtBusy(true);
    setWtError(undefined);
    try {
      await invoke('worktrees.remove', {
        workspacePath: props.workspacePath,
        worktreePath: item.path,
        force: item.dirtyCount > 0,
      });
      worktrees.refresh();
    } catch (err) {
      setWtError(err);
      toast.error(formatError(err).message);
    } finally {
      setWtBusy(false);
    }
  }

  function insertMention(entry: WorkspaceTreeEntry) {
    if (!canMention()) return;
    props.onInsertFileMention?.({
      kind: entry.kind === 'directory' ? 'dir' : 'file',
      relPath: entry.displayPath,
      name: entry.name,
    });
  }

  async function copyPath(entry: WorkspaceTreeEntry, mode: 'relative' | 'absolute') {
    const value = mode === 'absolute' && entry.path ? entry.path : entry.displayPath;
    try {
      await navigator.clipboard.writeText(value);
      toast.info(t('desktop.bots.filesPathCopied'));
    } catch {
      toast.error(t('desktop.bots.filesCopyFailed'));
    }
  }

  async function revealOrOpen(entry: WorkspaceTreeEntry | null, mode: 'reveal' | 'openSystem') {
    if (remote.isRemote()) return;
    try {
      await invoke('workspace.revealOrOpen', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        path: entry ? entry.path || entry.displayPath : '',
        mode,
      });
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  function startCreate(parentDisplayPath: string, depth: number, kind: 'file' | 'directory') {
    if (!canWrite()) return;
    if (tree.query().trim().length > 0 || tree.isSearching()) {
      tree.clearSearchImmediate();
    }
    let resolvedParent = parentDisplayPath;
    let resolvedDepth = depth;
    if (!resolvedParent && tree.rootsMeta().length > 1) {
      const writableRoot = tree.rootsMeta().find((r) => r.writable);
      if (writableRoot) {
        resolvedParent = writableRoot.label;
        resolvedDepth = 1;
      }
    }
    if (resolvedParent) tree.ensureFolderExpanded(resolvedParent);
    tree.setRenamingPath(undefined);
    tree.setPendingCreate({ parentDisplayPath: resolvedParent, depth: resolvedDepth, kind });
  }

  async function commitCreate(parentDisplayPath: string, kind: 'file' | 'directory', rawName: string) {
    const invalid = validateEntryNameClient(rawName);
    tree.setPendingCreate(undefined);
    if (invalid === 'invalid') {
      toast.error(t('desktop.bots.filesInvalidName'));
      return;
    }
    if (invalid === 'empty') return;
    try {
      const res = await invoke<{ ok: boolean; entry: WorkspaceTreeEntry }>('workspace.createEntry', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        parentPath: parentDisplayPath || undefined,
        name: rawName.trim(),
        kind,
      });
      await tree.refreshSilent();
      if (res?.entry) {
        tree.setSelectedPath(res.entry.displayPath);
        if (kind === 'file') {
          setPreviewEntry(res.entry);
        } else {
          tree.ensureFolderExpanded(res.entry.displayPath);
        }
      }
      toast.success(kind === 'directory' ? t('desktop.bots.filesFolderCreated') : t('desktop.bots.filesFileCreated'));
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  async function commitRename(entry: WorkspaceTreeEntry, rawNewName: string) {
    const invalid = validateEntryNameClient(rawNewName);
    tree.setRenamingPath(undefined);
    if (invalid === 'invalid') {
      toast.error(t('desktop.bots.filesInvalidName'));
      return;
    }
    if (invalid === 'empty' || rawNewName.trim() === entry.name) return;
    try {
      const res = await invoke<{ ok: boolean; oldDisplayPath: string; entry: WorkspaceTreeEntry }>(
        'workspace.renameEntry',
        {
          botId: props.botId,
          ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          path: entry.path || entry.displayPath,
          newName: rawNewName.trim(),
        },
      );
      if (entry.kind === 'directory' && res?.entry) {
        tree.remapExpandedAfterRename(entry.displayPath, res.entry.displayPath);
      }
      if (res?.entry) {
        tree.setSelectedPath(res.entry.displayPath);
      }
      await tree.refreshSilent();
      toast.info(t('desktop.bots.filesRenamed'));
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  async function confirmMoveToTrash() {
    const target = trashTarget();
    if (!target || trashBusy()) return;
    setTrashBusy(true);
    try {
      await invoke('workspace.trashEntry', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        path: target.path || target.displayPath,
      });
      setTrashTarget(undefined);
      if (previewEntry()?.displayPath === target.displayPath) {
        setPreviewEntry(undefined);
      }
      await tree.refreshSilent();
      toast.info(t('desktop.bots.filesMovedToTrash', { name: target.name }));
    } catch (err) {
      toast.error(formatError(err).message);
    } finally {
      setTrashBusy(false);
    }
  }

  async function handleDropExternalFiles(targetDirDisplayPath: string, files: File[]) {
    if (!canWrite() || files.length === 0) return;
    const sourcePaths = extractLocalFilePaths(files);
    if (sourcePaths.length === 0) return;
    try {
      const res = await invoke<{ ok: boolean; copied: WorkspaceTreeEntry[] }>('workspace.copyIntoDir', {
        botId: props.botId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        targetDir: targetDirDisplayPath || undefined,
        sourcePaths,
      });
      if (res?.copied?.length) {
        if (targetDirDisplayPath) tree.ensureFolderExpanded(targetDirDisplayPath);
        await tree.refreshSilent();
        toast.success(t('desktop.bots.filesCopiedIntoWorkspace', { count: res.copied.length }));
      }
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  function handleViewportKeyDown(event: KeyboardEvent) {
    if (tree.renamingPath() || tree.pendingCreate()) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

    const entryRows = tree
      .flattenedRows()
      .filter((row): row is Extract<FlattenedTreeRow, { kind: 'entry' }> => row.kind === 'entry');
    if (!entryRows.length) return;

    const currentIdx = entryRows.findIndex((row) => row.entry.displayPath === tree.selectedPath());
    const current = currentIdx >= 0 ? entryRows[currentIdx] : undefined;

    const selectAndFocusRow = (displayPath: string) => {
      tree.setSelectedPath(displayPath);
      const container = viewportEl();
      if (!container) return;
      const flatIdx = tree
        .flattenedRows()
        .findIndex((row) => row.kind === 'entry' && row.entry.displayPath === displayPath);
      if (shouldWindow() && flatIdx >= 0) {
        const pitch = resolveFileTreeRowPitch();
        const rowTop = flatIdx * pitch;
        const rowBottom = rowTop + pitch;
        if (rowTop < container.scrollTop) {
          container.scrollTop = rowTop;
          setScrollTop(rowTop);
        } else if (rowBottom > container.scrollTop + container.clientHeight) {
          const nextTop = Math.max(0, rowBottom - container.clientHeight);
          container.scrollTop = nextTop;
          setScrollTop(nextTop);
        }
      }
      queueMicrotask(() => {
        const items = container.querySelectorAll<HTMLElement>('.workspace-tree-item');
        for (const item of items) {
          if (item.dataset.relpath === displayPath) {
            item.scrollIntoView?.({ block: 'nearest' });
            item.querySelector<HTMLElement>('.workspace-tree-row-main')?.focus();
            break;
          }
        }
      });
    };

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = entryRows[Math.min(entryRows.length - 1, currentIdx + 1)];
      if (next) selectAndFocusRow(next.entry.displayPath);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = entryRows[Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1)];
      if (prev) selectAndFocusRow(prev.entry.displayPath);
    } else if (event.key === 'ArrowRight' && current?.entry.kind === 'directory' && !tree.isSearching()) {
      event.preventDefault();
      if (!tree.expandedDirs().has(current.entry.displayPath)) {
        tree.toggleFolder(current.entry.displayPath);
      }
    } else if (event.key === 'ArrowLeft' && current?.entry.kind === 'directory' && !tree.isSearching()) {
      event.preventDefault();
      if (tree.expandedDirs().has(current.entry.displayPath)) {
        tree.toggleFolder(current.entry.displayPath);
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && current) {
      event.preventDefault();
      if (event.key === ' ' && current.entry.kind !== 'file') return;
      if (current.entry.kind === 'directory') {
        tree.toggleFolder(current.entry.displayPath);
      } else {
        setPreviewEntry(current.entry);
      }
    } else if (
      event.key === 'F2' &&
      current &&
      canWrite() &&
      current.entry.writable !== false &&
      !current.entry.isRoot
    ) {
      event.preventDefault();
      tree.setRenamingPath(current.entry.displayPath);
    }
  }

  const sortOptions = [
    { value: 'name', labelKey: 'desktop.bots.filesSortName' },
    { value: 'modified', labelKey: 'desktop.bots.filesSortModified' },
    { value: 'size', labelKey: 'desktop.bots.filesSortSize' },
  ] as const satisfies ReadonlyArray<{
    value: WorkspaceFileSort;
    labelKey: 'desktop.bots.filesSortName' | 'desktop.bots.filesSortModified' | 'desktop.bots.filesSortSize';
  }>;

  return (
    <section class="detail-section workspace-files-panel">
      <div class="workspace-files-toolbar">
        <label class="search-field compact-search workspace-files-search">
          <Icon name="search" size="sm" />
          <input
            type="search"
            value={tree.query()}
            placeholder={t('desktop.bots.filterFiles')}
            aria-label={t('desktop.bots.filterWorkspaceFiles')}
            onInput={(e) => tree.setQuery(e.currentTarget.value)}
          />
        </label>

        <Show when={!tree.isSearching() && tree.expandedDirs().size > 0}>
          <button
            type="button"
            class="icon-button workspace-toolbar-btn"
            title={t('desktop.bots.filesCollapseAll')}
            aria-label={t('desktop.bots.filesCollapseAll')}
            onClick={() => tree.collapseAll()}
          >
            <Icon name="up" size="sm" />
          </button>
        </Show>

        <button
          ref={sortBtnRef}
          type="button"
          class={['icon-button workspace-toolbar-btn', { 'is-active': tree.sortBy() !== 'name' }]}
          aria-haspopup="menu"
          aria-expanded={sortMenuOpen() ? 'true' : 'false'}
          title={t('desktop.bots.filesSortTooltip')}
          aria-label={t('desktop.bots.filesSortTooltip')}
          onClick={() => setSortMenuOpen((v) => !v)}
        >
          <Icon name="sort" size="sm" />
        </button>

        <button
          ref={moreBtnRef}
          type="button"
          class="icon-button workspace-toolbar-btn"
          aria-haspopup="menu"
          aria-expanded={toolbarMenuOpen() ? 'true' : 'false'}
          title={t('desktop.bots.filesMoreActions')}
          aria-label={t('desktop.bots.filesMoreActions')}
          onClick={() => setToolbarMenuOpen((v) => !v)}
        >
          <Icon name="more" size="sm" />
        </button>
      </div>

      {/* Sort menu */}
      <AnchoredMenuPortal
        open={sortMenuOpen()}
        anchorEl={sortBtnRef}
        align="end"
        minWidth={148}
        onClose={() => setSortMenuOpen(false)}
      >
        <For each={sortOptions}>
          {(opt) => (
            <button
              type="button"
              class={['nav-link', { 'is-selected': tree.sortBy() === opt.value }]}
              onClick={() => {
                tree.setSortBy(opt.value);
                setSortMenuOpen(false);
              }}
            >
              <Icon name={tree.sortBy() === opt.value ? 'check' : 'sort'} size="sm" />
              <span>{t(opt.labelKey)}</span>
            </button>
          )}
        </For>
      </AnchoredMenuPortal>

      {/* Toolbar more menu */}
      <AnchoredMenuPortal
        open={toolbarMenuOpen()}
        anchorEl={moreBtnRef}
        align="end"
        minWidth={184}
        onClose={() => setToolbarMenuOpen(false)}
      >
        <Show when={canWrite()}>
          <button
            type="button"
            class="nav-link"
            onClick={() => {
              setToolbarMenuOpen(false);
              startCreate('', 0, 'file');
            }}
          >
            <Icon name="plus" size="sm" />
            <span>{t('desktop.bots.filesNewFile')}</span>
          </button>
          <button
            type="button"
            class="nav-link"
            onClick={() => {
              setToolbarMenuOpen(false);
              startCreate('', 0, 'directory');
            }}
          >
            <Icon name="folder" size="sm" />
            <span>{t('desktop.bots.filesNewFolder')}</span>
          </button>
          <div class="popover-divider" role="separator" />
        </Show>

        <Show when={!remote.isRemote()}>
          <button
            type="button"
            class="nav-link"
            onClick={() => {
              tree.setIncludeHidden(!tree.includeHidden());
              setToolbarMenuOpen(false);
            }}
          >
            <Icon name={tree.includeHidden() ? 'eyeOff' : 'eye'} size="sm" />
            <span>
              {tree.includeHidden() ? t('desktop.bots.filesHideIgnored') : t('desktop.bots.filesShowIgnored')}
            </span>
          </button>
          <Show when={props.workspacePath}>
            <button
              type="button"
              class="nav-link"
              onClick={() => {
                setToolbarMenuOpen(false);
                void revealOrOpen(null, 'reveal');
              }}
            >
              <Icon name="folder" size="sm" />
              <span>{t('desktop.execution.showInFinder')}</span>
            </button>
          </Show>
        </Show>

        <button
          type="button"
          class="nav-link"
          onClick={() => {
            setToolbarMenuOpen(false);
            void tree.refresh();
          }}
        >
          <Icon name="refresh" size="sm" />
          <span>{t('common.action.refresh')}</span>
        </button>

        <Show when={!remote.isRemote() && props.workspacePath && !props.archived && !worktrees.error()}>
          <div class="popover-divider" role="separator" />
          <button
            type="button"
            class="nav-link"
            disabled={wtBusy()}
            onClick={() => {
              setToolbarMenuOpen(false);
              void createWorktree();
            }}
          >
            <Icon name="fork" size="sm" />
            <span>{t('desktop.bots.newGitWorktree')}</span>
          </button>
        </Show>
      </AnchoredMenuPortal>

      <Loading active={tree.loading() && tree.flattenedRows().length === 0} />
      <ErrorNotice error={tree.error()} showCode={false} onRetry={() => void tree.refresh()} />

      <div
        ref={setViewportEl}
        class={['workspace-tree-viewport', { 'is-drop-active': rootDropActive() }]}
        tabindex={0}
        role="tree"
        aria-label={t('desktop.bots.workspaceFiles')}
        onScroll={(event) => {
          if (!shouldWindow()) return;
          const target = event.currentTarget;
          if (scrollRafId !== undefined) return;
          if (typeof requestAnimationFrame === 'function') {
            scrollRafId = requestAnimationFrame(() => {
              scrollRafId = undefined;
              setScrollTop(target.scrollTop);
            });
          } else {
            setScrollTop(target.scrollTop);
          }
        }}
        onKeyDown={handleViewportKeyDown}
        onDragOver={(event) => {
          const types = [...(event.dataTransfer?.types ?? [])];
          if (types.includes(COMPOSER_FILE_DRAG_MIME)) {
            event.stopPropagation();
            return;
          }
          if (!types.includes('Files')) return;
          event.stopPropagation();
          if (!canWrite()) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
          setRootDropActive(true);
        }}
        onDragLeave={(event) => {
          if (!rootDropActive()) return;
          const related = event.relatedTarget as Node | null;
          if (related && (event.currentTarget as HTMLElement).contains(related)) return;
          setRootDropActive(false);
        }}
        onDrop={(event) => {
          const types = [...(event.dataTransfer?.types ?? [])];
          if (types.includes(COMPOSER_FILE_DRAG_MIME)) {
            event.stopPropagation();
            event.preventDefault();
            return;
          }
          if (!types.includes('Files')) return;
          event.stopPropagation();
          event.preventDefault();
          setRootDropActive(false);
          if (!canWrite()) return;
          const files = [...(event.dataTransfer?.files ?? [])];
          void handleDropExternalFiles('', files);
        }}
      >
        <Show
          when={tree.flattenedRows().length > 0}
          fallback={
            <Show when={!tree.loading()}>
              <Empty
                icon="folder"
                compact
                label={
                  tree.isSearching() ? t('desktop.bots.filesNoSearchMatches') : t('desktop.bots.noFilesInWorkspace')
                }
              />
            </Show>
          }
        >
          <ul
            class="workspace-tree-list"
            style={
              shouldWindow()
                ? {
                    'padding-top': `${windowedSlice().padTop}px`,
                    'padding-bottom': `${windowedSlice().padBottom}px`,
                  }
                : undefined
            }
          >
            <For each={windowedSlice().rows}>
              {(row) => {
                if (row.kind === 'pending_create') {
                  return (
                    <WorkspaceInlineNameRow
                      kind={row.entryKind}
                      depth={row.depth}
                      placeholder={
                        row.entryKind === 'directory'
                          ? t('desktop.bots.filesNewFolderPlaceholder')
                          : t('desktop.bots.filesNewFilePlaceholder')
                      }
                      onSubmit={(name) => void commitCreate(row.parentDisplayPath, row.entryKind, name)}
                      onCancel={() => tree.setPendingCreate(undefined)}
                    />
                  );
                }
                if (row.kind === 'truncated') {
                  return (
                    <li class="workspace-tree-truncated muted" style={{ 'padding-left': `${22 + row.depth * 14}px` }}>
                      {t('desktop.bots.filesTruncatedNotice')}
                    </li>
                  );
                }
                const entry = row.entry;
                return (
                  <Show
                    when={tree.renamingPath() === entry.displayPath}
                    fallback={
                      <WorkspaceFileRow
                        entry={entry}
                        depth={row.depth}
                        expanded={tree.expandedDirs().has(entry.displayPath)}
                        loading={tree.loadingDirs().has(entry.displayPath)}
                        selected={tree.selectedPath() === entry.displayPath}
                        menuOpen={rowMenu()?.entry.displayPath === entry.displayPath}
                        searchMode={tree.isSearching()}
                        sortBy={tree.sortBy()}
                        canMention={canMention()}
                        canDropExternal={canWrite()}
                        onToggleFolder={(item) => tree.toggleFolder(item.displayPath)}
                        onSelect={(item) => tree.setSelectedPath(item.displayPath)}
                        onOpenFile={(item) => setPreviewEntry(item)}
                        onInsertMention={insertMention}
                        onOpenMenu={(item, anchorEl) =>
                          setRowMenu((prev) =>
                            prev?.entry.displayPath === item.displayPath ? undefined : { entry: item, anchorEl },
                          )
                        }
                        onContextMenu={(item, anchorPoint) => setRowMenu({ entry: item, anchorPoint })}
                        onDropExternalFiles={(dirPath, files) => void handleDropExternalFiles(dirPath, files)}
                      />
                    }
                  >
                    <WorkspaceInlineNameRow
                      kind={entry.kind}
                      depth={tree.isSearching() ? 0 : row.depth}
                      initialValue={entry.name}
                      cancelWhenUnchanged
                      onSubmit={(nextName) => void commitRename(entry, nextName)}
                      onCancel={() => tree.setRenamingPath(undefined)}
                    />
                  </Show>
                );
              }}
            </For>
          </ul>
        </Show>
      </div>

      {/* Auto-hiding collapsible Git worktree dock */}
      <Show when={!remote.isRemote() && props.workspacePath && !worktrees.error()}>
        <WorktreeFooterBar
          worktrees={worktrees.data() ?? []}
          busy={wtBusy()}
          error={wtError()}
          archived={props.archived}
          onCreate={() => void createWorktree()}
          onRemove={(item) => void removeWorktree(item)}
        />
      </Show>

      {/* Row & context menu */}
      <AnchoredMenuPortal
        open={Boolean(rowMenu())}
        anchorEl={rowMenu()?.anchorEl}
        anchorPoint={rowMenu()?.anchorPoint}
        align="end"
        minWidth={176}
        onClose={() => setRowMenu(undefined)}
      >
        <Show when={rowMenu()?.entry}>
          {(item) => {
            const isDir = () => item().kind === 'directory';
            const writableItem = () => canWrite() && item().writable !== false;
            const depthOf = () => {
              const found = tree
                .flattenedRows()
                .find((r) => r.kind === 'entry' && r.entry.displayPath === item().displayPath);
              return found ? found.depth : 0;
            };
            return (
              <>
                <Show
                  when={!isDir()}
                  fallback={
                    <>
                      <button
                        type="button"
                        class="nav-link"
                        onClick={() => {
                          const target = item();
                          setRowMenu(undefined);
                          tree.toggleFolder(target.displayPath);
                        }}
                      >
                        <Icon name={tree.expandedDirs().has(item().displayPath) ? 'up' : 'down'} size="sm" />
                        <span>
                          {tree.expandedDirs().has(item().displayPath)
                            ? t('desktop.bots.filesCollapseFolder')
                            : t('desktop.bots.filesExpandFolder')}
                        </span>
                      </button>
                      <Show when={writableItem()}>
                        <button
                          type="button"
                          class="nav-link"
                          onClick={() => {
                            const target = item();
                            const nextDepth = depthOf() + 1;
                            setRowMenu(undefined);
                            startCreate(target.displayPath, nextDepth, 'file');
                          }}
                        >
                          <Icon name="plus" size="sm" />
                          <span>{t('desktop.bots.filesNewFile')}</span>
                        </button>
                        <button
                          type="button"
                          class="nav-link"
                          onClick={() => {
                            const target = item();
                            const nextDepth = depthOf() + 1;
                            setRowMenu(undefined);
                            startCreate(target.displayPath, nextDepth, 'directory');
                          }}
                        >
                          <Icon name="folder" size="sm" />
                          <span>{t('desktop.bots.filesNewFolder')}</span>
                        </button>
                      </Show>
                    </>
                  }
                >
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      setPreviewEntry(target);
                    }}
                  >
                    <Icon name="eye" size="sm" />
                    <span>{t('desktop.bots.filesPreviewOrEdit')}</span>
                  </button>
                </Show>

                <Show when={canMention()}>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      insertMention(target);
                    }}
                  >
                    <span class="workspace-file-at-glyph is-menu-icon" aria-hidden="true">
                      @
                    </span>
                    <span>{t('desktop.bots.filesInsertMention')}</span>
                  </button>
                </Show>

                <div class="popover-divider" role="separator" />

                <button
                  type="button"
                  class="nav-link"
                  onClick={() => {
                    const target = item();
                    setRowMenu(undefined);
                    void copyPath(target, 'relative');
                  }}
                >
                  <Icon name="copy" size="sm" />
                  <span>{t('desktop.bots.filesCopyRelativePath')}</span>
                </button>
                <Show when={!remote.isRemote() && item().path}>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      void copyPath(target, 'absolute');
                    }}
                  >
                    <Icon name="copy" size="sm" />
                    <span>{t('desktop.bots.filesCopyFullPath')}</span>
                  </button>
                </Show>

                <Show when={!remote.isRemote()}>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      void revealOrOpen(target, 'reveal');
                    }}
                  >
                    <Icon name="folder" size="sm" />
                    <span>{t('desktop.execution.showInFinder')}</span>
                  </button>
                  <Show when={!isDir()}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        const target = item();
                        setRowMenu(undefined);
                        void revealOrOpen(target, 'openSystem');
                      }}
                    >
                      <Icon name="arrowUpRight" size="sm" />
                      <span>{t('desktop.bots.filesOpenExternal')}</span>
                    </button>
                  </Show>
                </Show>

                <Show when={writableItem() && !item().isRoot}>
                  <div class="popover-divider" role="separator" />
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      tree.setRenamingPath(target.displayPath);
                    }}
                  >
                    <Icon name="edit" size="sm" />
                    <span>{t('common.action.rename')}</span>
                  </button>
                  <button
                    type="button"
                    class="nav-link danger"
                    onClick={() => {
                      const target = item();
                      setRowMenu(undefined);
                      setTrashTarget(target);
                    }}
                  >
                    <Icon name="trash" size="sm" />
                    <span>{t('desktop.bots.filesMoveToTrash')}</span>
                  </button>
                </Show>
              </>
            );
          }}
        </Show>
      </AnchoredMenuPortal>

      {/* Unified preview & light-edit modal */}
      <Show when={previewEntry()} keyed>
        {(entry) => (
          <WorkspaceFilePreviewModal
            botId={props.botId}
            entry={entry}
            archived={props.archived}
            canMention={canMention()}
            onInsertMention={insertMention}
            onReveal={(item) => void revealOrOpen(item, 'reveal')}
            onOpenExternal={(item) => void revealOrOpen(item, 'openSystem')}
            onCopyPath={(item, mode) => void copyPath(item, mode)}
            onSaved={() => void tree.refreshSilent()}
            onClose={() => setPreviewEntry(undefined)}
          />
        )}
      </Show>

      {/* Confirmed Move-to-Trash modal */}
      <Show when={trashTarget()} keyed>
        {(target) => (
          <Modal
            title={
              target.kind === 'directory'
                ? t('desktop.bots.filesTrashFolderTitle')
                : t('desktop.bots.filesTrashFileTitle')
            }
            onClose={() => {
              if (!trashBusy()) setTrashTarget(undefined);
            }}
          >
            <p class="workspace-trash-confirm-copy">{t('desktop.bots.filesTrashConfirmBody', { name: target.name })}</p>
            <p class="muted workspace-trash-confirm-path">{target.displayPath}</p>
            <div class="dialog-footer-actions">
              <Action disabled={trashBusy()} onClick={() => setTrashTarget(undefined)}>
                {t('common.action.cancel')}
              </Action>
              <Action danger disabled={trashBusy()} onClick={() => void confirmMoveToTrash()}>
                {trashBusy() ? t('desktop.bots.working') : t('desktop.bots.filesMoveToTrash')}
              </Action>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
