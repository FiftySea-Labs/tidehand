import type { EditorView } from '@codemirror/view';
import { markdownTransferTargets, planMarkdownTransfer } from '@tidehand/composer-kit';
import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { createContext, createMemo, createSignal, onCleanup, onSettled, Show, untrack, useContext } from 'solid-js';
import { inspectMarkdownSelection } from '../../../../shared/markdown-selection';
import type { ProjectManifestV1 } from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { createKeyedEffect } from '../../../ui/reactivity';
import { supportsReceipts, createOperationFeedback, type ProjectWriteResult } from '../project-operation-feedback';
import type { ProjectActiveSelection } from '../live-types';
import { ProjectDirectoryPicker } from '../ProjectDirectoryPicker';
import { useDirectoryShortcuts } from '../project-directory-shortcuts';
import { newEntryDirectory, noteTarget } from '../project-entry-navigation';
import { checkTransferPaths, transferWarnings } from './project-markdown-transfer';
import {
  captureSelection,
  canLinkSelection,
  dailySelectionTarget,
  suggestedSelectionTitle,
} from './project-selection-target';

type Scope = {
  project: { id: string };
  selection: ProjectActiveSelection;
  manifest?: ProjectManifestV1;
  dailyJournalEnabled: boolean;
  canWrite: boolean;
  canManage: boolean;
  obsidianNewFileFolder?: string;
  obsidianDailyNotesPathTemplate?: string;
  onFileMutated: () => void;
  onSelectEntry: (selection: ProjectActiveSelection) => void;
};
export const ProjectSelectionScope = createContext<Scope | null>(null);

type Source = {
  projectId: string;
  relPath: string;
  editor: () => EditorView | undefined;
  headless?: boolean;
  register?: (handlers?: {
    canExtract: () => boolean;
    canAppendDaily: () => boolean;
    extract: () => void;
    appendDaily: () => void;
  }) => void;
};
type Request = {
  snapshot: NonNullable<ReturnType<typeof captureSelection>>;
  journal?: NonNullable<ReturnType<typeof dailySelectionTarget>>;
  projectId: string;
  sourcePath: string;
  hostId: string;
  mutationId: string;
  selection: ReturnType<typeof inspectMarkdownSelection>;
  currentScope: () => boolean;
};

export function ProjectSelectionWorkflows(props: Source) {
  const scope = useContext(ProjectSelectionScope);
  if (!scope) return;
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [request, setRequest] = createSignal<Request>();
  const allowed = () =>
    scope.canWrite && (!remote.isRemote() || remote.activeHost()?.capabilities?.includes('project-selection-v1'));
  const identity = () =>
    JSON.stringify([
      remote.activeHost()?.hostId,
      buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl),
      scope.project.id,
      scope.selection.relPath,
      props.projectId,
      props.relPath,
      allowed(),
    ]);
  createKeyedEffect(identity, () => setRequest(undefined));
  const journal = () =>
    dailySelectionTarget(scope.manifest?.dailyNote?.pathTemplate?.trim() || scope.obsidianDailyNotesPathTemplate);
  const open = (daily: boolean) => {
    const editor = props.editor();
    const snapshot = captureSelection(editor);
    if (
      !allowed() ||
      !snapshot ||
      !editor ||
      scope.project.id !== props.projectId ||
      scope.selection.relPath !== props.relPath
    )
      return;
    const key = identity();
    const { from, to } = editor.state.selection.main;
    const start = editor.state.sliceDoc(0, from).length;
    const selection = inspectMarkdownSelection(
      editor.state.sliceDoc(),
      start,
      start + editor.state.sliceDoc(from, to).length,
    );
    const target = daily ? journal() : undefined;
    if (daily && (!target || target.relPath === props.relPath)) return;
    setRequest({
      snapshot,
      selection,
      currentScope: () => identity() === key,
      journal: target,
      sourcePath: props.relPath,
      projectId: props.projectId,
      hostId: remote.activeHost()?.hostId ?? 'local',
      mutationId: crypto.randomUUID(),
    });
  };
  const canAppendDaily = () =>
    Boolean(allowed() && scope.dailyJournalEnabled && journal() && journal()?.relPath !== props.relPath);
  onSettled(() => {
    props.register?.({
      canExtract: () => Boolean(allowed()),
      canAppendDaily,
      extract: () => open(false),
      appendDaily: () => open(true),
    });
    return () => props.register?.(undefined);
  });
  return (
    <Show when={allowed()}>
      <Show when={!props.headless}>
        <button type="button" class="project-ghost-btn" onClick={() => open(false)}>
          {t('desktop.projects.selectionExtract')}
        </button>
        <Show when={canAppendDaily()}>
          <button type="button" class="project-ghost-btn" onClick={() => open(true)}>
            {t('desktop.projects.selectionAppend')}
          </button>
        </Show>
      </Show>
      <Show when={request()}>
        {(req) => (
          <SelectionDialog source={props} scope={scope} request={req()} onClose={() => setRequest(undefined)} />
        )}
      </Show>
    </Show>
  );
}

function SelectionDialog(props: { source: Source; scope: Scope; request: Request; onClose: () => void }) {
  const { t, formatError } = usePreferences();
  const showResult = createOperationFeedback();
  const receiptHost = useRemoteContext();
  const { scope, request } = untrack(() => ({ scope: props.scope, request: props.request }));
  const getEditor = props.source.editor;
  const original = untrack(getEditor);
  const { projectId, hostId, sourcePath, snapshot, journal } = request;
  const shortcuts = useDirectoryShortcuts(
    () => projectId,
    () => hostId,
  );
  const [name, setName] = createSignal(suggestedSelectionTitle(snapshot.text));
  const [directory, setDirectory] = createSignal(
    untrack(() => newEntryDirectory({ kind: 'file', relPath: sourcePath }, scope.obsidianNewFileFolder)),
  );
  const [browsing, setBrowsing] = createSignal(false);
  const [replace, setReplace] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const target = () => (!/[/\\\r\n]/.test(name()) ? noteTarget(name(), directory()) : undefined);
  const path = () => journal?.relPath ?? target()?.relPath ?? '';
  const paths = markdownTransferTargets(sourcePath, request.selection);
  const [readable, setReadable] = createSignal(new Set<string>());
  const [checking, setChecking] = createSignal(paths.length > 0);
  const planFor = (target: string) =>
    planMarkdownTransfer(sourcePath, target, request.selection, {
      readablePaths: readable(),
      quoted: !!journal,
    });
  const plan = createMemo(() => planFor(path()));
  const literal = () => !checking() && !!plan().unresolved.length;
  const content = () => (checking() || literal() ? request.selection.text : plan().body);
  const canReplace = () => !journal && !checking() && snapshot.canReplace && !plan().keepSource;
  const invalidLink = () => canReplace() && replace() && !canLinkSelection(path());
  const action = () => (journal ? t('desktop.projects.selectionAppend') : t('desktop.projects.selectionExtract'));
  let active = true;
  let sending = false;
  onCleanup(() => {
    active = false;
  });
  const sameProject = request.currentScope;
  const sameSource = () =>
    active &&
    sameProject() &&
    scope.canWrite &&
    props.source.projectId === projectId &&
    props.source.relPath === sourcePath &&
    snapshot.current(props.source.editor());
  onSettled(() => {
    if (paths.length)
      void checkTransferPaths(projectId, paths, sameSource).then((verified) => {
        if (!active || !sameProject()) return;
        setReadable(verified);
        setChecking(false);
      });
  });
  function close() {
    active = false;
    props.onClose();
    restoreEditorFocus();
  }
  function restoreEditorFocus() {
    // The modal and the selection toolbar can both unmount after the edit.
    // Wait for removal so the dialog no longer makes the editor inert.
    requestAnimationFrame(() => {
      if (!original?.dom?.isConnected || original !== getEditor() || original.state.readOnly) return;
      if (!sameProject() || !scope.canWrite || scope.selection.relPath !== sourcePath) return;
      if (document.querySelector('dialog[open]')) return;
      original.focus();
    });
  }
  async function submit() {
    if (sending || checking() || browsing() || invalidLink()) return;
    if (!sameSource() || (journal && !scope.dailyJournalEnabled)) {
      setFailure(t('desktop.projects.selectionChanged'));
      return;
    }
    const extract = target();
    if (!journal && !extract) {
      setFailure(t('desktop.projects.navInvalidPath'));
      return;
    }
    const expected = path();
    if (expected === sourcePath) {
      setFailure(t('desktop.projects.navExisting'));
      return;
    }
    const link = canReplace() && replace();
    const body = content();
    const asWritten = literal();
    sending = true;
    setBusy(true);
    setFailure('');
    try {
      if (paths.length && !asWritten) {
        const verified = await checkTransferPaths(projectId, paths, sameSource);
        if (!sameSource() || path() !== expected || (journal && !scope.dailyJournalEnabled)) {
          if (active) setFailure(t('desktop.projects.selectionChanged'));
          return;
        }
        if (verified.size !== paths.length) {
          setReadable(verified);
          setFailure(t('desktop.projects.transferChanged'));
          return;
        }
      }
      const result = journal
        ? await invoke<ProjectWriteResult>('projects.files.append', {
            projectId,
            relPath: journal.relPath,
            sectionHeading: journal.section,
            journalDate: journal.date,
            content: body
              .split('\n')
              .map((line) => '> ' + line)
              .join('\n'),
            clientMutationId: request.mutationId,
            createIfMissing: true,
          })
        : await invoke<{ relPath: string; existed?: boolean }>('projects.files.createEntry', {
            projectId,
            parentRelDir: extract!.directory,
            name: extract!.name,
            kind: 'md',
            initialContent: body,
            ...(supportsReceipts(receiptHost) ? { clientMutationId: request.mutationId } : {}),
          });
      if (!active || !sameProject()) return;
      if ('existed' in result && result.existed) {
        setFailure(t('desktop.projects.navExisting'));
        return;
      }
      const relPath = result.relPath;
      const unexpected =
        ('replayed' in result && result.replayed === true) ||
        relPath !== expected ||
        (!asWritten && planFor(relPath).body !== body);
      const current = sameSource();
      const retained = link && (unexpected || !current || !snapshot.replace(props.source.editor(), relPath));
      if (!journal && active) shortcuts.remember(directory());
      scope.onFileMutated();
      if (active && current) close();
      else if (active) props.onClose();
      const message = unexpected
        ? t('desktop.projects.transferUnexpected', { path: relPath })
        : journal
          ? t('desktop.projects.selectionAppended', { path: relPath })
          : retained
            ? t('desktop.projects.selectionRetained', { path: relPath })
            : t('desktop.projects.convSavedToNote', { path: relPath });
      showResult(
        projectId,
        result,
        message,
        () => {
          if (sameProject()) scope.onSelectEntry({ kind: 'file', relPath });
        },
        unexpected,
      );
    } catch (error) {
      const message =
        error instanceof Error && error.message === 'FILE_ALREADY_EXISTS'
          ? t('desktop.projects.navExisting')
          : formatError(error).message;
      if (active && sameProject()) setFailure(message);
    } finally {
      sending = false;
      setBusy(false);
    }
  }
  return (
    <Modal title={action()} onClose={close} preventDismiss={busy()}>
      <form
        class="form"
        style={{ display: 'grid', gap: '12px', 'grid-template-columns': 'minmax(0, 1fr)' }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!literal()) void submit();
        }}
      >
        <Show
          when={!journal}
          fallback={
            <span>
              {t('desktop.projects.selectionJournalTarget', {
                date: journal?.date ?? '',
                section: journal?.section ?? '',
              })}
            </span>
          }
        >
          <label class="field">
            <span>{t('desktop.projects.colName')}</span>
            <input
              autofocus
              required
              maxlength={160}
              type="text"
              disabled={busy()}
              value={name()}
              onFocus={(e) => e.currentTarget.select()}
              onInput={(e) => {
                setName(e.currentTarget.value);
                setFailure('');
              }}
            />
          </label>
          <ProjectDirectoryPicker
            projectId={projectId}
            directory={directory()}
            disabled={busy()}
            open={browsing()}
            onOpenChange={setBrowsing}
            pinned={shortcuts.pinned()}
            recent={shortcuts.recent()}
            current={newEntryDirectory({ kind: 'file', relPath: sourcePath })}
            canManage={scope.canManage}
            onSelect={(path) => {
              setDirectory(path);
              setFailure('');
            }}
          />
        </Show>
        <span class="project-conv-meta" style={{ 'overflow-wrap': 'anywhere' }}>
          {path()}
        </span>
        <div style={{ 'white-space': 'pre-wrap', 'overflow-wrap': 'anywhere', 'max-height': '18vh', overflow: 'auto' }}>
          {content()}
        </div>
        <Show when={checking()}>
          <span role="status">{t('desktop.projects.transferChecking')}</span>
        </Show>
        <Show when={!checking() && !literal() && plan().rewritten}>
          <span class="project-conv-meta">{t('desktop.projects.transferRewritten', { count: plan().rewritten })}</span>
        </Show>
        <Show when={literal()}>
          <div role="alert">
            {transferWarnings(t, plan().unresolved)} {t('desktop.projects.transferKeep')}
          </div>
        </Show>
        <Show when={canReplace()}>
          <label>
            <input
              type="checkbox"
              disabled={busy()}
              checked={replace()}
              onChange={(e) => setReplace(e.currentTarget.checked)}
            />{' '}
            {t('desktop.projects.selectionReplace')}
          </label>
        </Show>
        <Show when={failure() || invalidLink()}>
          <div role="alert">{failure() || t('desktop.projects.selectionInvalidLink')}</div>
        </Show>
        <div class="project-modal-actions">
          <Action disabled={busy()} onClick={close}>
            {t('desktop.projects.cancelEdit')}
          </Action>
          <button
            type={literal() ? 'button' : 'submit'}
            onClick={() => {
              if (literal()) void submit();
            }}
            class="project-neutral-cta"
            disabled={busy() || checking() || browsing() || invalidLink()}
          >
            {literal() ? t('desktop.projects.transferLiteral') : action()}
          </button>
        </div>
      </form>
    </Modal>
  );
}
