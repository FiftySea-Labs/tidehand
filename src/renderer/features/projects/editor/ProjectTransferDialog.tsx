import { SelectMenu } from '../../../ui/SelectMenu';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { markdownTransferTargets, planMarkdownTransfer, type MarkdownTransferSelection } from '@tidehand/composer-kit';
import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { createMemo, createSignal, For, onCleanup, onSettled, Show, useContext } from 'solid-js';
import { inspectMarkdownSelection } from '../../../../shared/markdown-selection';
import type { ProjectFileReadResult } from '../../../../shared/projects';
import { invoke, HostFailure } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { toast } from '../../../ui/toast';
import { createOperationFeedback, supportsReceipts, type ProjectWriteResult } from '../project-operation-feedback';
import { validDirectory } from '../project-entry-navigation';
import type { DocumentMemory } from '../projectDocumentState';
import { documentSections } from './document-sections';
import { ProjectSelectionScope } from './ProjectSelectionWorkflows';
import { captureSelection } from './project-selection-target';
import { checkTransferPaths, transferWarnings } from './project-markdown-transfer';
import { loadProjectDraft, projectDraftScope } from './projectDraftStore';

type Source = {
  projectId: string;
  sourcePath?: string;
  selection: MarkdownTransferSelection;
  recent?: string[];
  target?: string;
  move?: () => boolean;
  current: () => boolean;
  canManage: boolean;
  open: (path: string) => void;
  close: () => void;
  complete: () => void;
};
export function ProjectTransferActions(props: {
  projectId: string;
  relPath: string;
  memory?: DocumentMemory;
  editor: () => EditorView | undefined;
  headless?: boolean;
  register?: (handlers?: { canTransfer: () => boolean; appendToDoc: () => void; moveToDoc: () => void }) => void;
}) {
  const scope = useContext(ProjectSelectionScope);
  if (!scope) return;
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [source, setSource] = createSignal<Source>();
  function open(move: boolean) {
    const editor = props.editor();
    const snapshot = captureSelection(editor);
    if (!editor || !snapshot || !scope?.canWrite) return;
    const { from, to } = editor.state.selection.main;
    const projectId = props.projectId,
      sourcePath = props.relPath;
    const selection = inspectMarkdownSelection(editor.state.doc.toString(), from, to);
    const current = () =>
      scope.canWrite &&
      scope.project.id === projectId &&
      scope.selection.relPath === sourcePath &&
      editor.dom.isConnected &&
      snapshot.current(props.editor());
    if (move && !snapshot.canReplace) {
      toast.info(t('desktop.projects.moduleProtected'));
      return;
    }
    setSource({
      projectId,
      sourcePath,
      selection,
      recent: props.memory?.recentPaths(),
      current,
      canManage: scope.canManage,
      move: move
        ? () => {
            if (!current()) return false;
            editor.dispatch({
              changes: { from, to, insert: '' },
              selection: { anchor: from },
              annotations: isolateHistory.of('full'),
            });
            return true;
          }
        : undefined,
      open: (path) => scope.onSelectEntry({ kind: 'file', relPath: path }),
      close: () => {
        setSource(undefined);
        requestAnimationFrame(() => {
          if (editor.dom.isConnected) editor.focus();
        });
      },
      complete: scope.onFileMutated,
    });
  }
  const canTransfer = () => Boolean(scope.canWrite && supportsReceipts(remote));
  onSettled(() => {
    props.register?.({
      canTransfer,
      appendToDoc: () => open(false),
      moveToDoc: () => open(true),
    });
    return () => props.register?.(undefined);
  });
  return (
    <Show when={canTransfer()}>
      <Show when={!props.headless}>
        <button type="button" class="project-ghost-btn" onClick={() => open(false)}>
          {t('desktop.projects.moduleAppend')}
        </button>
        <button type="button" class="project-ghost-btn" onClick={() => open(true)}>
          {t('desktop.projects.moduleMove')}
        </button>
      </Show>
      <Show when={source()}>{(s) => <ProjectTransferDialog source={s()} />}</Show>
    </Show>
  );
}

type File = ProjectFileReadResult & { content: string; sha256: string };
export function ProjectTransferDialog(props: { source: Source }) {
  const src = props.source;
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const show = createOperationFeedback();
  const identity = () =>
    JSON.stringify([remote.activeHost()?.hostId, buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl)]);
  const key = identity(),
    hostId = projectDraftScope(remote.activeHost());
  const { projectId, sourcePath, selection } = src;
  const [path, setPath] = createSignal(src.target ?? '');
  const [file, setFile] = createSignal<File>();
  const [line, setLine] = createSignal(0);
  const [error, setError] = createSignal('');
  const [pending, setPending] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [verified, setVerified] = createSignal(new Set<string>());
  const paths = sourcePath ? markdownTransferTargets(sourcePath, selection) : [];
  const plan = createMemo(() => planMarkdownTransfer(sourcePath, path(), selection, { readablePaths: verified() }));
  const literal = () => plan().unresolved.length > 0;
  const body = () => (literal() ? selection.text : plan().body);
  const sections = createMemo(() => documentSections(file()?.content ?? ''));
  const at = () => sections().find((s) => s.line === line())?.to;
  const nearby = () => {
    const text = file()?.content ?? '';
    const pos = at() ?? text.length;
    return { before: text.slice(Math.max(0, pos - 144), pos), after: text.slice(pos, pos + 144) };
  };
  const eligible = (p: string) =>
    validDirectory(p) &&
    /\.(md|markdown)$/i.test(p) &&
    p.normalize().toLowerCase() !== sourcePath?.normalize().toLowerCase();
  let active = true;
  onCleanup(() => {
    active = false;
  });
  const current = () => active && identity() === key && supportsReceipts(remote) && src.current();
  const invalid = () => setError(t('desktop.projects.moduleUnavailable'));
  const hasDraft = async (p: string) => !!(await loadProjectDraft(hostId, projectId, p));
  function reset(p: string) {
    if (busy() || pending()) return;
    setPath(p);
    setLine(0);
    setFile(undefined);
    setError('');
  }
  async function preview() {
    const relPath = path();
    if (!eligible(relPath) || !current() || busy() || pending()) return invalid();
    setBusy(true);
    setError('');
    setLine(0);
    setFile(undefined);
    try {
      const [target, draft, readable] = await Promise.all([
        invoke<ProjectFileReadResult>('projects.files.read', { projectId, relPath }),
        hasDraft(relPath),
        checkTransferPaths(projectId, paths, current),
      ]);
      if (
        !current() ||
        draft ||
        target.relPath !== relPath ||
        target.truncated ||
        typeof target.content !== 'string' ||
        !target.sha256 ||
        target.capability?.tier !== 'editable' ||
        !target.capability.editable ||
        (!src.canManage && target.capability.aiReadOnly)
      )
        return invalid();
      setVerified(readable);
      setFile({ ...target, content: target.content, sha256: target.sha256 });
    } catch (err) {
      if (current()) setError(formatError(err).message);
    } finally {
      setBusy(false);
    }
  }
  function success(result: ProjectWriteResult, allowMove: boolean) {
    if (identity() !== key) return;
    const moved = !!(allowMove && current() && src.move?.());
    const path = result.relPath;
    const message = t(
      moved
        ? 'desktop.projects.moduleMoved'
        : src.move
          ? 'desktop.projects.moduleRetained'
          : 'desktop.projects.selectionAppended',
      { path },
    );
    if (active) {
      src.complete();
      src.close();
    }
    // Undoing the target alone after a move would remove both copies.
    show(projectId, moved ? { ...result, undoUntil: undefined } : result, message, () => src.open(path));
  }
  async function check() {
    if (!pending() || identity() !== key) return;
    try {
      const outcome = await invoke<ProjectWriteResult & { state: string }>('projects.operations.status', {
        projectId,
        clientMutationId: pending(),
      });
      if (outcome.state === 'committed' && outcome.relPath === path() && outcome.sha256) {
        success(outcome, false);
        return;
      }
    } catch {
      /* A lost response is not proof that append failed. */
    }
    setError(t('desktop.projects.modulePending'));
  }
  async function submit() {
    if (busy()) return;
    if (pending()) {
      setBusy(true);
      try {
        await check();
      } finally {
        setBusy(false);
      }
      return;
    }
    const target = file();
    if (!target || !current() || (src.move && plan().keepSource)) return invalid();
    setBusy(true);
    setError('');
    try {
      const readable = await checkTransferPaths(projectId, paths, current);
      if (!current() || (await hasDraft(target.relPath)) || !current()) return invalid();
      if (!literal() && readable.size !== paths.length) {
        setFile(undefined);
        setError(t('desktop.projects.transferChanged'));
        return;
      }
      const clientMutationId = crypto.randomUUID();
      setPending(clientMutationId);
      const result = await invoke<ProjectWriteResult & { moveAccepted?: boolean; replayed?: boolean }>(
        'projects.files.append',
        {
          projectId,
          relPath: target.relPath,
          exactMarkdown: true,
          ...(src.move ? { moveIntent: true } : {}),
          expectedSha256: target.sha256,
          createIfMissing: false,
          content: body(),
          clientMutationId,
          ...(line() ? { insertAt: at() } : {}),
        },
      );
      if (result.operationId !== clientMutationId || !result.sha256 || result.relPath !== target.relPath) {
        await check();
        return;
      }
      success(result, result.moveAccepted === true && !result.replayed && !result.undoUntil);
    } catch (err) {
      if (err instanceof HostFailure && err.code === 'FILE_CONFLICT') {
        setPending('');
        setFile(undefined);
        setError(t('desktop.projects.moduleChanged'));
      } else if (pending()) await check();
      else setError(formatError(err).message);
    } finally {
      setBusy(false);
    }
  }
  onSettled(() => {
    if (src.target) void preview();
  });
  const action = () => t(src.move ? 'desktop.projects.moduleMoveNow' : 'desktop.projects.moduleAppendNow');
  return (
    <Show when={key === identity()}>
      <Modal title={action()} preventDismiss={busy()} onClose={src.close}>
        <div class="form project-writing-form">
          <div class="project-writing-row">
            <label class="field">
              {t('desktop.projects.modulePath')}
              <input
                type="text"
                autofocus
                value={path()}
                disabled={!!src.target || busy() || !!pending()}
                onInput={(e) => reset(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.isComposing) void preview();
                }}
              />
            </label>
            <Action disabled={busy() || !!pending() || !eligible(path())} onClick={() => void preview()}>
              {t('desktop.projects.modulePreview')}
            </Action>
          </div>
          <Show when={!file() && !src.target}>
            <For each={src.recent?.filter(eligible).slice(0, 6)}>
              {(p) => (
                <button
                  type="button"
                  class="project-ghost-btn"
                  disabled={busy()}
                  onClick={() => {
                    reset(p);
                    void preview();
                  }}
                >
                  {p}
                </button>
              )}
            </For>
          </Show>
          <Show when={file()}>
            <label class="field">
              {t('desktop.projects.moduleTarget')}
              <SelectMenu
                class="project-section-select"
                ariaLabel={t('desktop.projects.moduleTarget')}
                disabled={busy() || !!pending()}
                value={String(line())}
                options={[
                  { value: '0', label: t('desktop.projects.moduleEnd') },
                  ...sections().map((section) => ({
                    value: String(section.line),
                    label: section.path + ' · ' + section.line,
                  })),
                ]}
                onChange={(value) => setLine(Number(value))}
              />
            </label>
            <div class="project-writing-preview">
              <span class="project-conv-meta">{nearby().before}</span>
              <div>{body()}</div>
              <span class="project-conv-meta">{nearby().after}</span>
            </div>
            <Show when={literal()}>
              <p role="alert">
                {transferWarnings(t, plan().unresolved)} {t('desktop.projects.transferKeep')}
              </p>
            </Show>
            <Show when={!literal() && plan().rewritten}>
              <p>{t('desktop.projects.transferRewritten', { count: plan().rewritten })}</p>
            </Show>
          </Show>
          <Show when={error()}>
            <div role="alert">{error()}</div>
          </Show>
          <div class="project-modal-actions">
            <Action disabled={busy()} onClick={src.close}>
              {t('common.action.cancel')}
            </Action>
            <button
              type="button"
              class="project-neutral-cta"
              disabled={busy() || !file() || !!(src.move && plan().keepSource)}
              onClick={() => void submit()}
            >
              {pending()
                ? t('desktop.projects.moduleCheckWrite')
                : literal()
                  ? t('desktop.projects.transferLiteral')
                  : action()}
            </button>
          </div>
        </div>
      </Modal>
    </Show>
  );
}
