import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { SkeletonRows } from '../../ui/motion/Skeleton';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection, ProjectListDirResponse } from './live-types';
import { requestTree } from './project-directory-shortcuts';
import { newEntryDirectory, parentDir } from './project-entry-navigation';
import { iconForProjectEntry } from './ProjectTreeRows';

interface AncestorSegment {
  name: string;
  relDir: string;
}

export function ProjectBreadcrumbBar(props: {
  projectId: string;
  selection: ProjectActiveSelection;
  canWrite?: boolean;
  canManage?: boolean;
  canCreate?: boolean;
  canRenameCurrent?: boolean;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
}) {
  const { t, formatError } = usePreferences();
  const [openTarget, setOpenTarget] = createSignal<
    | { kind: 'dir'; relDir: string; anchor: HTMLElement }
    | { kind: 'overflow'; anchor: HTMLElement }
    | { kind: 'leaf'; anchor: HTMLElement }
  >();

  createEffect(
    () => [props.projectId, props.selection.relPath, props.selection.kind] as const,
    () => {
      setOpenTarget(undefined);
    },
  );

  const relPath = () => props.selection.relPath;

  const ancestors = createMemo<AncestorSegment[]>(() => {
    const raw = relPath();
    if (!raw) return [];
    const parts = raw.split('/').filter(Boolean);
    const out: AncestorSegment[] = [];
    for (let i = 0; i < parts.length - 1; i++) {
      out.push({
        name: parts[i]!,
        relDir: parts.slice(0, i + 1).join('/'),
      });
    }
    return out;
  });

  const leafName = createMemo(() => {
    const raw = relPath();
    if (!raw) return t('desktop.projects.settingsInboxDirRoot');
    return raw.split('/').pop() || raw;
  });

  const visibleAncestors = createMemo(() => {
    const all = ancestors();
    if (all.length <= 2) {
      return { first: all[0], hidden: [] as AncestorSegment[], tail: all.slice(1) };
    }
    return {
      first: all[0],
      hidden: all.slice(1, -1),
      tail: [all[all.length - 1]!],
    };
  });

  const activeBrowseDir = () => {
    const cur = openTarget();
    return cur?.kind === 'dir' ? cur.relDir : undefined;
  };

  const dirListing = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () => {
      const target = activeBrowseDir();
      return target !== undefined ? { projectId: props.projectId, relDir: target } : undefined;
    },
    false,
  );

  const canCreateInBrowsedDir = () => {
    const writable = props.canWrite ?? props.canCreate;
    if (!writable) return false;
    if (props.canManage !== false) return true;
    return !dirListing.data()?.aiReadOnlyDir;
  };

  async function copyPath() {
    setOpenTarget(undefined);
    try {
      await navigator.clipboard.writeText(relPath());
      toast.success(t('common.action.copied'));
    } catch (error) {
      toast.error(formatError(error).message);
    }
  }

  function toggleDirMenu(relDir: string, anchor: HTMLElement) {
    const cur = openTarget();
    if (cur?.kind === 'dir' && cur.relDir === relDir && cur.anchor === anchor) {
      setOpenTarget(undefined);
    } else {
      setOpenTarget({ kind: 'dir', relDir, anchor });
    }
  }

  return (
    <nav class="project-breadcrumb" aria-label={t('desktop.projects.breadcrumbAria')}>
      <Show when={ancestors().length === 0 && relPath()}>
        <button
          type="button"
          class={[
            'project-crumb-seg',
            'is-root-icon',
            { 'is-open': openTarget()?.kind === 'dir' && activeBrowseDir() === '' },
          ]}
          title={t('desktop.projects.settingsInboxDirRoot')}
          aria-label={t('desktop.projects.settingsInboxDirRoot')}
          onClick={(e) => toggleDirMenu('', e.currentTarget)}
        >
          <Icon name="folder" size="xs" />
        </button>
        <span class="project-crumb-sep" aria-hidden="true">
          /
        </span>
      </Show>

      <Show when={visibleAncestors().first}>
        {(first) => (
          <>
            <button
              type="button"
              class={[
                'project-crumb-seg',
                { 'is-open': openTarget()?.kind === 'dir' && activeBrowseDir() === first().relDir },
              ]}
              title={first().relDir}
              onClick={(e) => toggleDirMenu(first().relDir, e.currentTarget)}
            >
              <span>{first().name}</span>
            </button>
            <span class="project-crumb-sep" aria-hidden="true">
              /
            </span>
          </>
        )}
      </Show>

      <Show when={visibleAncestors().hidden.length > 0}>
        <button
          type="button"
          class={['project-crumb-seg', 'is-ellipsis', { 'is-open': openTarget()?.kind === 'overflow' }]}
          title={t('desktop.projects.ancestorFolders')}
          aria-label={t('desktop.projects.ancestorFolders')}
          onClick={(e) => {
            const anchor = e.currentTarget;
            setOpenTarget((cur) => (cur?.kind === 'overflow' ? undefined : { kind: 'overflow', anchor }));
          }}
        >
          ···
        </button>
        <span class="project-crumb-sep" aria-hidden="true">
          /
        </span>
      </Show>

      <For each={visibleAncestors().tail}>
        {(seg) => (
          <>
            <button
              type="button"
              class={[
                'project-crumb-seg',
                { 'is-open': openTarget()?.kind === 'dir' && activeBrowseDir() === seg.relDir },
              ]}
              title={seg.relDir}
              onClick={(e) => toggleDirMenu(seg.relDir, e.currentTarget)}
            >
              <span>{seg.name}</span>
            </button>
            <span class="project-crumb-sep" aria-hidden="true">
              /
            </span>
          </>
        )}
      </For>

      <button
        type="button"
        class={['project-crumb-leaf', 'project-file-path', { 'is-open': openTarget()?.kind === 'leaf' }]}
        title={relPath() || t('desktop.projects.settingsInboxDirRoot')}
        aria-expanded={openTarget()?.kind === 'leaf' ? 'true' : 'false'}
        onClick={(e) => {
          const anchor = e.currentTarget;
          setOpenTarget((cur) => (cur?.kind === 'leaf' ? undefined : { kind: 'leaf', anchor }));
        }}
      >
        <Icon
          name={
            props.selection.kind === 'dir'
              ? 'folder'
              : iconForProjectEntry({
                  name: leafName(),
                  relPath: relPath(),
                  kind: 'file',
                  ext: '',
                  size: 0,
                  mtimeMs: 0,
                  tier: 'editable',
                  editable: true,
                  aiReadOnly: false,
                })
          }
          size="xs"
        />
        <b>{leafName()}</b>
      </button>

      <AnchoredMenuPortal
        open={Boolean(openTarget())}
        anchorEl={openTarget()?.anchor}
        minWidth={228}
        align="start"
        class="project-portal-menu project-breadcrumb-menu"
        onClose={() => setOpenTarget(undefined)}
      >
        <Show when={openTarget()?.kind === 'overflow'}>
          <For each={visibleAncestors().hidden}>
            {(seg) => (
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  const anchor = openTarget()?.anchor;
                  if (anchor) setOpenTarget({ kind: 'dir', relDir: seg.relDir, anchor });
                }}
              >
                <Icon name="folder" size="sm" />
                <span class="project-tree-name">{seg.name}</span>
                <Icon name="next" size="xs" />
              </button>
            )}
          </For>
        </Show>

        <Show when={openTarget()?.kind === 'dir' ? openTarget() : undefined}>
          {(_dirTarget) => {
            const currentDir = () => activeBrowseDir() ?? '';
            const entries = () => dirListing.data()?.entries ?? [];
            return (
              <>
                <Show when={currentDir()}>
                  <button
                    type="button"
                    class="project-popover-item is-muted-head"
                    onClick={() => {
                      const anchor = openTarget()?.anchor;
                      if (anchor) setOpenTarget({ kind: 'dir', relDir: parentDir(currentDir()), anchor });
                    }}
                  >
                    <Icon name="prev" size="xs" />
                    <span class="project-tree-name">
                      {parentDir(currentDir())
                        ? parentDir(currentDir()).split('/').pop()
                        : t('desktop.projects.settingsInboxDirRoot')}
                    </span>
                  </button>
                  <div class="project-popover-divider" />
                </Show>

                <div class="project-breadcrumb-siblings">
                  <Show when={!dirListing.loading() || dirListing.data()} fallback={<SkeletonRows count={2} />}>
                    <Show
                      when={entries().length > 0}
                      fallback={
                        <div class="project-tree-empty">
                          {dirListing.error()
                            ? formatError(dirListing.error()).message
                            : t('desktop.projects.emptyFolder')}
                        </div>
                      }
                    >
                      <For each={entries()}>
                        {(entry) => {
                          const isCurrentOrAncestor = () =>
                            relPath() === entry.relPath || relPath().startsWith(`${entry.relPath}/`);
                          return (
                            <button
                              type="button"
                              class={['project-popover-item', { 'is-selected': isCurrentOrAncestor() }]}
                              title={entry.relPath}
                              onClick={(e) => {
                                if (entry.kind === 'dir') {
                                  if (e.altKey) {
                                    setOpenTarget(undefined);
                                    props.onSelectEntry?.({ kind: 'dir', relPath: entry.relPath });
                                  } else {
                                    const anchor = openTarget()?.anchor;
                                    if (anchor) setOpenTarget({ kind: 'dir', relDir: entry.relPath, anchor });
                                  }
                                  return;
                                }
                                setOpenTarget(undefined);
                                props.onSelectEntry?.({ kind: 'file', relPath: entry.relPath });
                              }}
                            >
                              <Icon name={iconForProjectEntry(entry)} size="sm" />
                              <span class="project-tree-name">{entry.name}</span>
                              <Show
                                when={entry.kind === 'dir'}
                                fallback={
                                  <Show when={relPath() === entry.relPath}>
                                    <Icon name="check" size="xs" />
                                  </Show>
                                }
                              >
                                <Icon name="next" size="xs" />
                              </Show>
                            </button>
                          );
                        }}
                      </For>
                    </Show>
                  </Show>
                </div>

                <div class="project-popover-divider" />
                <button
                  type="button"
                  class="project-popover-item"
                  onClick={() => {
                    const dir = currentDir();
                    setOpenTarget(undefined);
                    requestTree({ action: 'reveal', projectId: props.projectId, path: dir });
                  }}
                >
                  <Icon name="search" size="sm" />
                  <span>{t('desktop.projects.navReveal')}</span>
                </button>
                <button
                  type="button"
                  class="project-popover-item"
                  onClick={() => {
                    const dir = currentDir();
                    setOpenTarget(undefined);
                    props.onSelectEntry?.({ kind: 'dir', relPath: dir });
                  }}
                >
                  <Icon name="grid" size="sm" />
                  <span>{t('desktop.projects.openFolderView')}</span>
                </button>
                <Show when={canCreateInBrowsedDir()}>
                  <button
                    type="button"
                    class="project-popover-item"
                    onClick={() => {
                      const dir = currentDir();
                      setOpenTarget(undefined);
                      requestTree({ action: 'new', projectId: props.projectId, path: dir });
                    }}
                  >
                    <Icon name="plus" size="sm" />
                    <span>{t('desktop.projects.navNewHere')}</span>
                  </button>
                </Show>
              </>
            );
          }}
        </Show>

        <Show when={openTarget()?.kind === 'leaf'}>
          <Show when={relPath()}>
            <Show when={props.canRenameCurrent}>
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  const target = relPath();
                  const kind = props.selection.kind;
                  setOpenTarget(undefined);
                  requestTree({ action: 'rename', projectId: props.projectId, path: target, kind });
                }}
              >
                <Icon name="edit" size="sm" />
                <span>{t('desktop.projects.renameFile')}</span>
              </button>
            </Show>
            <button
              type="button"
              class="project-popover-item"
              onClick={() => {
                setOpenTarget(undefined);
                requestTree({ action: 'reveal', projectId: props.projectId, path: relPath() });
              }}
            >
              <Icon name="search" size="sm" />
              <span>{t('desktop.projects.navReveal')}</span>
            </button>
            <button type="button" class="project-popover-item" onClick={() => void copyPath()}>
              <Icon name="copy" size="sm" />
              <span>{t('desktop.projects.copyRelPath')}</span>
            </button>
          </Show>
          <Show when={props.canCreate}>
            <button
              type="button"
              class="project-popover-item"
              onClick={() => {
                setOpenTarget(undefined);
                requestTree({ action: 'new', projectId: props.projectId, path: newEntryDirectory(props.selection) });
              }}
            >
              <Icon name="plus" size="sm" />
              <span>{t('desktop.projects.navNewHere')}</span>
            </button>
          </Show>
        </Show>
      </AnchoredMenuPortal>
    </nav>
  );
}
