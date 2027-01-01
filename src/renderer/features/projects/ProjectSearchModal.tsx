import { createMemo, createSignal, For, Show, onCleanup } from 'solid-js';
import type { ProjectConversationSummary, ProjectPropertiesSummary, ProjectSearchMode } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { ProjectSearchModes, ProjectSearchStatus } from './ProjectSearchControls';
import { projectRecentFiles } from './project-recent-files';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection, ProjectListDirResponse } from './live-types';
import { isInside, newEntryDirectory, noteTarget, parentDir, validDirectory } from './project-entry-navigation';
import { createProjectSearchController, createProjectSearchKeyboard } from './project-search-controller';

export function ProjectSearchModal(props: {
  projectId: string;
  initialQuery?: string;
  initialMode?: ProjectSearchMode;
  onBodyQuery?: (query: string) => void;
  canWrite?: boolean;
  defaultDir?: string;
  selection?: ProjectActiveSelection;
  recentEntries?: readonly ProjectActiveSelection[];
  onBeforePathChange?: (action: () => void) => void;
  onCreateNote?: (title: string, parentRelDir: string) => Promise<boolean>;
  onOpenDirectory?: (relPath: string) => void;
  onOpenFile: (relPath: string, lineNumber?: number, pdfPage?: number) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onClose: () => void;
}) {
  const { t, formatError } = usePreferences();
  const [query, setQuery] = createSignal(props.initialQuery ?? '');
  const [mode, setMode] = createSignal<ProjectSearchMode>(props.initialMode ?? 'all');
  const [composing, setComposing] = createSignal(false);
  const originalFocus = document.activeElement;
  const [creating, setCreating] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [needsFolder, setNeedsFolder] = createSignal('');
  const [allowFolder, setAllowFolder] = createSignal(false);
  let disposed = false;
  let submitting = false;
  onCleanup(() => {
    disposed = true;
    if (originalFocus instanceof HTMLElement && originalFocus.isConnected) originalFocus.focus({ preventScroll: true });
  });
  let inputRef: HTMLInputElement | undefined;
  let resultsRef: HTMLDivElement | undefined;
  const authorizedRecent = projectRecentFiles(
    () => props.projectId,
    () => props.recentEntries ?? [],
  );
  const search = createProjectSearchController({
    projectId: () => props.projectId,
    query,
    mode,
    composing,
    recent: () => authorizedRecent().map((entry) => entry.relPath),
  });
  const files = () => search.result()?.files ?? [];
  const recent = createMemo(() => {
    if (query().trim() || mode() === 'body' || search.blocked() || composing()) return [];
    const scopes = search.scopes();
    const entries = authorizedRecent().filter(
      (entry) =>
        (mode() !== 'quick' || entry.kind === 'file') &&
        (!scopes?.length || scopes.some((dir) => isInside(entry.relPath, dir))),
    );
    return [...new Map(entries.map((entry) => [entry.relPath, entry])).values()].sort(
      (a, b) => Number(a.relPath === props.selection?.relPath) - Number(b.relPath === props.selection?.relPath),
    );
  });
  const directories = () => (props.onOpenDirectory ? search.directories() : []);
  const conversations = () => search.result()?.conversations ?? [];
  const count = () => files().length + directories().length + conversations().length + recent().length;
  const keyboard = createProjectSearchKeyboard(
    search.key,
    () => {
      const raw = query().trim().replaceAll('\\', '/').replace(/\/$/, '');
      const exactDir = directories().indexOf(raw);
      if (exactDir >= 0) return files().length + exactDir;
      return count() ? 0 : -1;
    },
    () => resultsRef,
  );
  const rowClass = (index: number) =>
    ['project-search-hit', { 'is-selected': keyboard.index() === index }] as [string, Record<string, boolean>];

  const propsSummary = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => (mode() === 'all' ? { projectId: props.projectId } : undefined),
    false,
  );

  function updateQuery(value: string) {
    setQuery(value);
    if (mode() === 'body') props.onBodyQuery?.(value);
    setFailure('');
    setNeedsFolder('');
    setAllowFolder(false);
  }

  function appendToken(token: string) {
    const cur = query().trim();
    if (cur.includes(token)) return;
    updateQuery(cur ? `${cur} ${token}` : token);
    inputRef?.focus();
  }

  const invalidSegment = createMemo(() => {
    const path = query().trim().replaceAll('\\', '/');
    if (!path.includes('/') || /^(in|path|dir):/i.test(path)) return;
    const segments = path.replace(/\/$/, '').split('/');
    for (const segment of segments) {
      if (!segment) return '/';
      if (!validDirectory(segment)) return segment;
    }
  });

  const target = createMemo(() => {
    if (
      mode() === 'body' ||
      search.result()?.partial ||
      search.result()?.indexState === 'stale' ||
      search.result()?.indexState === 'building'
    )
      return;
    if (!props.canWrite || !props.onCreateNote || !search.result()) return;
    const raw = query().trim().replaceAll('\\', '/');
    if (mode() === 'quick' && /#L\d+$/i.test(raw)) return;
    const next = noteTarget(raw, newEntryDirectory(props.selection, props.defaultDir));
    if (!next || directories().includes(raw)) return;
    if (files().some((hit) => hit.relPath.toLowerCase() === next.relPath.toLowerCase())) return;
    return next;
  });

  function open(entry: ProjectActiveSelection) {
    props.onClose();
    if (entry.kind === 'dir') props.onOpenDirectory?.(entry.relPath);
    else if (entry.pdfPage) props.onOpenFile(entry.relPath, undefined, entry.pdfPage);
    else props.onOpenFile(entry.relPath, entry.lineNumber);
  }

  async function createNote() {
    const next = target();
    if (!next || submitting || disposed) return;
    submitting = true;
    const originalKey = search.key();
    const projectId = props.projectId;
    setCreating(true);
    setFailure('');
    try {
      if (next.directory && !allowFolder()) {
        try {
          await invoke<ProjectListDirResponse>('projects.files.listDir', { projectId, relDir: next.directory });
        } catch (error) {
          if (error instanceof Error && error.message === 'FILE_NOT_FOUND') {
            setNeedsFolder(next.directory);
            return;
          }
          throw error;
        }
      }
      if (disposed || !props.canWrite || search.key() !== originalKey) return;
      if ((await props.onCreateNote?.(next.name, next.directory)) && !disposed) props.onClose();
    } catch (error) {
      setFailure(
        error instanceof Error && error.message === 'FILE_ALREADY_EXISTS'
          ? t('desktop.projects.navExisting')
          : formatError(error).message,
      );
    } finally {
      submitting = false;
      setCreating(false);
    }
  }

  return (
    <Modal title={t('desktop.projects.searchProjectTitle')} class="project-quick-dialog" onClose={props.onClose}>
      <div class="project-search-modal-body">
        <ProjectSearchModes
          mode={mode()}
          disabled={creating()}
          onMode={(next) => {
            setMode(next);
            if (next === 'body') props.onBodyQuery?.(query());
            setFailure('');
            setNeedsFolder('');
            setAllowFolder(false);
          }}
          focus={() => inputRef?.focus()}
        />
        <div class="project-search-input-row">
          <Icon name="search" size="sm" />
          <input
            ref={inputRef}
            autofocus
            type="search"
            value={query()}
            readonly={creating()}
            placeholder={t(
              mode() === 'quick'
                ? 'desktop.projects.quickPlaceholder'
                : mode() === 'body'
                  ? 'desktop.projects.searchBody'
                  : 'desktop.projects.searchProjectPlaceholder',
            )}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={(e) => {
              setComposing(false);
              updateQuery(e.currentTarget.value);
            }}
            onInput={(e) => updateQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && !composing() && !creating()) {
                e.preventDefault();
                const order: ProjectSearchMode[] = ['quick', 'body', 'all'];
                const curIdx = order.indexOf(mode());
                const next = order[(curIdx + (e.shiftKey ? order.length - 1 : 1)) % order.length]!;
                setMode(next);
                if (next === 'body') props.onBodyQuery?.(query());
                return;
              }
              if (!composing() && !creating() && e.currentTarget.value.trim() === query().trim()) keyboard.onKeyDown(e);
            }}
          />
          <Show when={query().length > 0 && !creating()}>
            <button
              type="button"
              class="project-search-clear-btn"
              aria-label={t('common.action.clear')}
              onClick={() => {
                updateQuery('');
                inputRef?.focus();
              }}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
          <Show when={search.loading() || creating()}>
            <span class="project-conv-meta">{t('desktop.projects.searching')}</span>
          </Show>
        </div>
        <Show when={mode() === 'all'}>
          <div class="project-search-chips">
            <For each={['ext:md', 'ext:pdf', 'ext:csv']}>
              {(item) => (
                <button
                  type="button"
                  class="project-filter-pill"
                  disabled={creating()}
                  onClick={() => appendToken(item)}
                >
                  {item}
                </button>
              )}
            </For>
            <For each={(propsSummary.data()?.tags ?? []).slice(0, 8)}>
              {(item) => (
                <button
                  type="button"
                  class="project-filter-pill"
                  disabled={creating()}
                  onClick={() => appendToken(`tag:${item.tag}`)}
                >
                  #{item.tag} ({item.count})
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="project-search-results" ref={resultsRef}>
          <Show
            when={
              !search.loading() &&
              !search.blocked() &&
              !composing() &&
              count() === 0 &&
              !search.result()?.partial &&
              !['stale', 'building'].includes(search.result()?.indexState ?? '')
            }
          >
            <p class="sidebar-empty">
              {search.error()
                ? formatError(search.error()).message
                : invalidSegment()
                  ? `${t('desktop.projects.navInvalidPath')} ${invalidSegment()}`
                  : query().trim()
                    ? t('desktop.projects.searchNoResults')
                    : t(
                        mode() === 'body'
                          ? 'desktop.projects.searchBody'
                          : mode() === 'quick'
                            ? 'desktop.projects.quickPlaceholder'
                            : 'desktop.projects.searchHint',
                      )}
            </p>
          </Show>
          <Show when={recent().length}>
            <div class="project-rail-section-label">{t('desktop.projects.navRecent')}</div>
            <For each={recent()}>
              {(entry, i) => {
                const base = () => entry.relPath.split('/').pop() || entry.relPath;
                const dir = () => parentDir(entry.relPath);
                return (
                  <button type="button" class={rowClass(i())} onClick={() => open(entry)}>
                    <span class="project-search-hit-top" style={{ width: '100%' }}>
                      <Icon name={entry.kind === 'dir' ? 'folder' : 'file'} size="sm" />
                      <span class="project-search-hit-title">{base()}</span>
                      <Show when={dir()}>
                        <span
                          class="project-conv-meta"
                          style={{
                            'margin-left': 'auto',
                            'max-width': '45%',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {dir()}
                        </span>
                      </Show>
                    </span>
                  </button>
                );
              }}
            </For>
          </Show>
          <Show when={files().length}>
            <div class="project-rail-section-label">
              {t('desktop.projects.searchFilesHeading', { count: files().length })}
            </div>
            <For each={files()}>
              {(hit, i) => {
                const dir = () => parentDir(hit.relPath);
                return (
                  <button
                    type="button"
                    class={rowClass(i())}
                    disabled={creating()}
                    onClick={() =>
                      void search.open(hit, (relPath, lineNumber, pdfPage) =>
                        open({ kind: 'file', relPath, lineNumber, pdfPage }),
                      )
                    }
                  >
                    <div class="project-search-hit-top" style={{ width: '100%' }}>
                      <Icon
                        name={hit.ext === '.pdf' ? 'filePdf' : hit.ext === '.csv' ? 'fileSheet' : 'file'}
                        size="sm"
                      />
                      <span class="project-search-hit-title">{hit.title || hit.relPath.split('/').pop()}</span>
                      <Show when={dir()}>
                        <span
                          class="project-conv-meta"
                          style={{
                            'margin-left': 'auto',
                            'max-width': '45%',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {dir()}
                        </span>
                      </Show>
                      <Show when={hit.page}>
                        <span class="project-tree-tag">p.{hit.page}</span>
                      </Show>
                      <Show when={hit.lineNumber && !hit.page}>
                        <span class="project-tree-tag">L{hit.lineNumber}</span>
                      </Show>
                    </div>
                    <Show when={hit.snippet}>
                      <div class="project-search-hit-snippet">{hit.snippet}</div>
                    </Show>
                  </button>
                );
              }}
            </For>
          </Show>
          <For each={directories()}>
            {(path, i) => (
              <button
                type="button"
                class={rowClass(files().length + i())}
                disabled={creating()}
                onClick={() => open({ kind: 'dir', relPath: path })}
              >
                <span class="project-search-hit-top">
                  <Icon name="folder" size="sm" />
                  {path}
                </span>
              </button>
            )}
          </For>
          <Show when={conversations().length}>
            <div class="project-rail-section-label" style={{ 'margin-top': '10px' }}>
              {t('desktop.projects.searchConvsHeading', { count: conversations().length })}
            </div>
            <For each={conversations()}>
              {(conv, i) => (
                <button
                  type="button"
                  class={rowClass(files().length + directories().length + i())}
                  disabled={creating()}
                  onClick={() => {
                    props.onClose();
                    props.onOpenConversation(conv);
                  }}
                >
                  <div class="project-search-hit-top">
                    <Icon name="chat" size="sm" />
                    <span class="project-search-hit-title">{conv.title}</span>
                    <span class="project-conv-meta">{conv.entityName}</span>
                  </div>
                </button>
              )}
            </For>
          </Show>
          <Show when={target()}>
            {(note) => (
              <div class="project-search-create-row">
                <Show when={needsFolder()}>
                  <label class="project-dir-confirm">
                    <input
                      type="checkbox"
                      checked={allowFolder()}
                      onChange={(e) => setAllowFolder(e.currentTarget.checked)}
                    />
                    {t('desktop.projects.navCreateParent', { path: needsFolder() })}
                  </label>
                </Show>
                <button
                  type="button"
                  class={rowClass(count())}
                  disabled={creating() || (!!needsFolder() && !allowFolder())}
                  onClick={() => {
                    if (props.onBeforePathChange) props.onBeforePathChange(() => void createNote());
                    else void createNote();
                  }}
                >
                  <div class="project-search-hit-top">
                    <Icon name="plus" size="sm" />
                    <span class="project-search-hit-title">
                      {t('desktop.projects.searchCreateNote', { title: note().relPath })}
                    </span>
                  </div>
                </button>
              </div>
            )}
          </Show>
          <Show when={failure()}>
            <p role="alert">{failure()}</p>
          </Show>
        </div>
        <ProjectSearchStatus search={search} focus={() => inputRef?.focus()} />
      </div>
    </Modal>
  );
}
