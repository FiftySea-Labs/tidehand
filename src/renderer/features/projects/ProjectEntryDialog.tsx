import { useRemoteContext } from '../../app/remote-context';
import { supportsReceipts } from './project-operation-feedback';
import { validInitialBody } from './ProjectDraftMenu';
import { warnAboutLiteralSnippet } from './editor/project-markdown-transfer';
import { createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ProjectDocumentTemplate } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection, ProjectFileEntry, ProjectListDirResponse } from './live-types';
import { ProjectDirectoryPicker } from './ProjectDirectoryPicker';
import { entryPath, newEntryDirectory, noteTarget, plannedMoves, validDirectory } from './project-entry-navigation';

export type ProjectEntryDialogState =
  | {
      mode: 'create';
      kind: 'md' | 'thesis' | 'folder' | 'csv';
      value: string;
      directory: string;
      template?: ProjectDocumentTemplate;
      choose?: boolean;
      initialContent?: string;
      unsaved?: boolean;
      sourcePath?: string;
    }
  | { mode: 'rename'; entry: ProjectFileEntry; value: string }
  | { mode: 'move'; sources: ProjectFileEntry[]; directory: string; value: string };

export function ProjectEntryDialog(props: {
  request: ProjectEntryDialogState;
  projectId: string;
  canManage?: boolean;
  canWrite: boolean;
  selection?: ProjectActiveSelection;
  shortcuts: { pinned: () => string[]; recent: () => string[]; remember: (dir: string) => void };
  onClose: () => void;
  onSelect: (selection: ProjectActiveSelection) => void;
  onBeforePathChange: (action: () => void) => void;
  onCreate: (input: Extract<ProjectEntryDialogState, { mode: 'create' }>) => Promise<void>;
  onPathChanged: (from: string, to: string, kind: 'file' | 'dir') => void;
  onMoved: (pending: ProjectFileEntry[]) => void;
}) {
  const { t, formatError } = usePreferences();
  const request = props.request;
  const remote = useRemoteContext();
  const enhanced = () => supportsReceipts(remote);
  const [keepBoth, setKeepBoth] = createSignal(false);
  const [names, setNames] = createSignal(new Map<string, string>());
  const [stop, setStop] = createSignal(false);
  function updateName(path: string, value: string) {
    setNames((prev) => new Map(prev).set(path, value));
  }
  const projectId = untrack(() => props.projectId);
  const [body, setBody] = createSignal(request.mode === 'create' ? request.initialContent : undefined);
  const [value, setValue] = createSignal(request.value);
  const [directory, setDirectory] = createSignal(request.mode === 'rename' ? '' : request.directory);
  const [browsing, setBrowsing] = createSignal(
    request.mode === 'move' || (request.mode === 'create' && !!request.choose),
  );
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [exists, setExists] = createSignal(false);
  const [confirmFolder, setConfirmFolder] = createSignal(false);
  const [allowFolder, setAllowFolder] = createSignal(false);
  let disposed = false;
  let submitting = false;
  let initialFocus = true;
  onCleanup(() => {
    disposed = true;
  });
  const target = () =>
    request.mode === 'create' && request.kind === 'md' && !request.template
      ? noteTarget(value(), directory())
      : undefined;
  const listing = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () => (request.mode === 'move' ? { projectId, relDir: directory() } : undefined),
    false,
  );
  const loaded = () => listing.data()?.relDir === directory() && !listing.error() && !listing.loading();
  const moves = createMemo(() =>
    request.mode === 'move' && loaded()
      ? plannedMoves(request.sources, directory(), listing.data()!.entries, {
          keepBoth: enhanced() && keepBoth(),
          names: enhanced() ? names() : undefined,
          manager: props.canManage,
        })
      : [],
  );
  const movable = createMemo(() => moves().filter((item) => !item.conflict));
  const stillHere = () => !disposed && projectId === props.projectId;
  function clearError() {
    setExists(false);
    setFailure('');
    setAllowFolder(false);
    setConfirmFolder(false);
  }

  async function move() {
    const pending: ProjectFileEntry[] = [];
    let moved = 0;
    const destination = directory();
    if (!movable().length) return;
    const batchId = crypto.randomUUID();
    setStop(false);
    for (const { entry, conflict, name } of moves()) {
      if (!stillHere()) return;
      if (stop() || conflict || !props.canWrite || (props.canManage === false && entry.aiReadOnly)) {
        pending.push(entry);
        continue;
      }
      try {
        const res = await invoke<{ newRelPath: string; historyUnavailable?: boolean }>('projects.files.move', {
          projectId,
          relPath: entry.relPath,
          targetParentRelDir: destination,
          ...(enhanced() ? { batchId, ...(name !== entry.name ? { targetName: name } : {}) } : {}),
        });
        if (!stillHere()) return;
        props.onPathChanged(entry.relPath, res.newRelPath, entry.kind);
        if (res.historyUnavailable) toast.warning(t('desktop.projects.moveHistoryError'));
        moved += 1;
      } catch (error) {
        pending.push(entry);
        setFailure(formatError(error).message);
      }
    }
    if (!stillHere()) return;
    if (moved) props.shortcuts.remember(destination);
    props.onMoved(pending);
    if (pending.length) {
      if (!moved) {
        listing.refresh();
        return;
      }
      toast.info(t('desktop.projects.navBatchResult', { moved, pending: pending.length }));
    } else toast.success(t('desktop.projects.movedSuccess'));
    props.onClose();
  }

  async function submit() {
    if (browsing() || submitting || !props.canWrite || !stillHere()) return;
    submitting = true;
    setBusy(true);
    setFailure('');
    try {
      if (request.mode === 'move') {
        await move();
        return;
      }
      const name = value().trim();
      if (request.mode === 'create') {
        const note = target();
        if ((request.kind === 'md' && !request.template && !note) || !validDirectory(directory())) {
          setFailure(t('desktop.projects.navInvalidPath'));
          return;
        }
        const parent = note?.directory ?? directory();
        if (parent && !allowFolder() && !request.template) {
          try {
            await invoke('projects.files.listDir', { projectId, relDir: parent });
          } catch (error) {
            if (error instanceof Error && error.message === 'FILE_NOT_FOUND') {
              setConfirmFolder(true);
              return;
            }
            throw error;
          }
        }
        if (!stillHere()) return;
        if (body() !== undefined && !validInitialBody(body()!)) return;
        if (body() && note && request.sourcePath !== note.relPath) warnAboutLiteralSnippet(t, body()!, note.relPath);
        await props.onCreate({
          ...request,
          value: note?.name ?? name,
          directory: parent,
          ...(body() !== undefined ? { initialContent: body() } : {}),
        });
      } else if (name !== request.entry.name) {
        const res = await invoke<{ newRelPath: string }>('projects.files.rename', {
          projectId,
          relPath: request.entry.relPath,
          newName: name,
        });
        if (stillHere()) props.onPathChanged(request.entry.relPath, res.newRelPath, request.entry.kind);
      }
      if (stillHere()) props.onClose();
    } catch (error) {
      if (error instanceof Error && error.message === 'FILE_ALREADY_EXISTS') {
        setExists(true);
        setFailure(t('desktop.projects.navExisting'));
      } else setFailure(formatError(error).message);
    } finally {
      submitting = false;
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t(
        request.mode === 'create'
          ? 'desktop.projects.newFile'
          : request.mode === 'rename'
            ? 'desktop.projects.renameFile'
            : 'desktop.projects.moveFile',
      )}
      preventDismiss={busy()}
      onClose={() => {
        if (!submitting) props.onClose();
      }}
    >
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy()) return;
          if (request.mode === 'create' && body() === undefined && !request.template)
            props.onBeforePathChange(() => void submit());
          else void submit();
        }}
      >
        <Show when={request.mode !== 'move'}>
          <label class="field">
            <span>{t('desktop.projects.colName')}</span>
            <input
              type="text"
              autofocus
              value={value()}
              required={
                request.mode !== 'create' ||
                !request.template ||
                request.template.fileNameTemplate.includes('{{title}}') ||
                request.template.bodyTemplate.includes('{{title}}')
              }
              maxlength={160}
              disabled={busy()}
              onFocus={(e) => {
                if (!initialFocus) return;
                initialFocus = false;
                const initial = e.currentTarget.value;
                const stem = initial.replace(/\.(md|markdown|csv)$/i, '');
                e.currentTarget.setSelectionRange(0, stem.length);
              }}
              onInput={(e) => {
                setValue(e.currentTarget.value);
                clearError();
              }}
              placeholder={t('desktop.projects.enterNamePlaceholder')}
            />
          </label>
        </Show>
        <Show when={request.mode !== 'rename'}>
          <span class="project-conv-meta">
            {t(request.mode === 'move' ? 'desktop.projects.targetDirLabel' : 'desktop.projects.navSaveIn')}
          </span>
          <ProjectDirectoryPicker
            open={browsing()}
            onOpenChange={setBrowsing}
            projectId={projectId}
            disabled={busy()}
            canManage={props.canManage}
            directory={target()?.directory ?? directory()}
            pinned={props.shortcuts.pinned()}
            recent={props.shortcuts.recent()}
            current={newEntryDirectory(props.selection)}
            excluded={
              request.mode === 'move'
                ? request.sources.filter((item) => item.kind === 'dir').map((item) => item.relPath)
                : []
            }
            onSelect={(dir) => {
              if (target()) setValue(target()!.name);
              setDirectory(dir);
              setNames(new Map());
              setKeepBoth(false);
              clearError();
            }}
          />
        </Show>
        <Show when={request.mode === 'create'}>
          <span class="project-entry-preview">
            {target()?.relPath ??
              entryPath(
                directory(),
                request.mode === 'create' && request.template
                  ? request.template.fileNameTemplate.replace(/\{\{(\w+)\}\}/g, (_, key) =>
                      key === 'title' || key === 'slug' ? value().trim() : '…',
                    )
                  : value().trim(),
              )}
          </span>
          <Show when={body() !== undefined}>
            <Show when={request.mode === 'create' && request.unsaved}>
              <div>{t('desktop.projects.moduleUnsaved')}</div>
            </Show>
            <label class="field">
              {t('desktop.projects.moduleBody')}
              <textarea
                rows={6}
                disabled={busy()}
                value={body()}
                onInput={(e) => {
                  setBody(e.currentTarget.value);
                  clearError();
                }}
              />
            </label>
            <Show when={!validInitialBody(body() ?? '')}>
              <span role="alert">{t('desktop.projects.moduleClipboardError')}</span>
            </Show>
          </Show>
          <Show when={request.mode === 'create' && request.template}>
            {(tpl) => (
              <div class="project-writing-preview">
                {Object.entries(tpl().frontmatter ?? {})
                  .map(([key, val]) => key + ' · ' + String(val))
                  .join('\n')}
                {'\n'}
                {tpl().bodyTemplate.replaceAll('{{title}}', () => value())}
              </div>
            )}
          </Show>
          <Show when={confirmFolder()}>
            <label class="project-dir-confirm">
              <input
                type="checkbox"
                checked={allowFolder()}
                onChange={(e) => setAllowFolder(e.currentTarget.checked)}
              />
              {t('desktop.projects.navCreateParent', { path: target()?.directory ?? directory() })}
            </label>
          </Show>
        </Show>
        <Show when={request.mode === 'move' && !browsing()}>
          <Show when={listing.error()}>
            <p role="alert">{formatError(listing.error()).message}</p>
          </Show>
          <Show when={enhanced() && (keepBoth() || moves().some((row) => row.duplicate && !row.blocked))}>
            <label class="project-dir-confirm">
              <input
                type="checkbox"
                checked={keepBoth()}
                disabled={busy()}
                onChange={(e) => setKeepBoth(e.currentTarget.checked)}
              />
              {t('desktop.projects.moveKeepBoth')}
            </label>
          </Show>
          <div class="project-dir-list">
            <For each={moves()} keyed={(r) => r.entry.relPath}>
              {(row) => (
                <div class="project-move-preview">
                  <span>{row().entry.relPath}</span>
                  <Show when={enhanced() && !row().blocked}>
                    <input
                      class="project-target-name"
                      aria-label={t('desktop.projects.moveRename') + ' ' + row().entry.relPath}
                      disabled={busy()}
                      value={row().name}
                      onInput={(e) => updateName(row().entry.relPath, e.currentTarget.value)}
                    />
                  </Show>
                  <Show when={row().conflict}>
                    <span>{t(row().blocked ? 'desktop.projects.moveBlocked' : 'desktop.projects.navBatchSkip')}</span>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={failure()}>
          <p role="alert">{failure()}</p>
        </Show>
        <div class="project-modal-actions">
          <Show when={busy() && request.mode === 'move' && moves().length > 1}>
            <Action disabled={stop()} onClick={() => setStop(true)}>
              {t('desktop.projects.moveStop')}
            </Action>
          </Show>
          <Action disabled={busy()} onClick={props.onClose}>
            {t('desktop.projects.cancelEdit')}
          </Action>
          <Show when={exists() && target()}>
            {(note) => (
              <Action
                onClick={() => {
                  props.onSelect({ kind: 'file', relPath: note().relPath });
                  props.onClose();
                }}
              >
                {t('desktop.projects.navOpenExisting')}
              </Action>
            )}
          </Show>
          <button
            type="submit"
            class="project-neutral-cta"
            disabled={
              busy() ||
              (body() !== undefined && !validInitialBody(body()!)) ||
              browsing() ||
              !props.canWrite ||
              (request.mode === 'move' && !movable().length) ||
              (confirmFolder() && !allowFolder()) ||
              exists()
            }
          >
            {request.mode === 'move'
              ? t('desktop.projects.navMoveItems', { count: movable().length })
              : t('desktop.projects.saveFile')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
