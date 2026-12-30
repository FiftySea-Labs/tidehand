import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import {
  buildEffectiveAclSignature,
  PROJECT_SNIPPETS_CAPABILITY,
  PROJECT_SNIPPET_MAX_NAME,
  type ProjectSnippet,
} from '@tidehand/remote-protocol';
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js';
import { HostFailure, invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { createKeyedEffect } from '../../../ui/reactivity';
import { toast } from '../../../ui/toast';
import { warnAboutLiteralSnippet } from './project-markdown-transfer';
import type { DocumentMemory } from '../projectDocumentState';

interface Source {
  editor: () => EditorView | undefined;
  projectId: string;
  relPath: string;
}

function createSnippetDialog(props: Source) {
  const remote = useRemoteContext();
  const scope = () => {
    const host = remote.activeHost();
    return JSON.stringify([
      host?.hostId,
      buildEffectiveAclSignature(host?.effectiveAcl),
      props.projectId,
      props.relPath,
    ]);
  };
  const supported = () =>
    !remote.isRemote() || remote.activeHost()?.capabilities?.includes(PROJECT_SNIPPETS_CAPABILITY);
  const [key, setKey] = createSignal<string>();
  createKeyedEffect(scope, () => {
    setKey(undefined);
  });
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  const open = () => setKey(scope());
  const visible = () => alive && key() === scope() && Boolean(supported());
  const close = () => {
    setKey(undefined);
    requestAnimationFrame(() => {
      if (alive && props.editor()?.dom.isConnected) props.editor()?.focus();
    });
  };
  return { supported, visible, open, close };
}

export function ProjectSnippetSave(props: Source & { memory: DocumentMemory }) {
  const { t, formatError } = usePreferences();
  const dialog = createSnippetDialog(props);
  const [name, setName] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  let selected = '';
  let saving = false;
  function saveHere() {
    props.memory.saveSnippet(selected);
    toast.success(t('desktop.projects.snippetSaved'));
    dialog.close();
  }
  function open() {
    const editor = props.editor();
    if (!editor || editor.state.readOnly || saving) return;
    const { from, to } = editor.state.selection.main;
    selected = editor.state.sliceDoc(from, to);
    if (!selected.trim()) return;
    if (!dialog.supported()) return saveHere();
    setName(
      selected
        .trim()
        .split(/[\r\n]/)[0]!
        .replace(/^#+\s*/, '')
        .slice(0, PROJECT_SNIPPET_MAX_NAME),
    );
    setError('');
    dialog.open();
  }
  async function saveOnHost() {
    if (!dialog.visible() || !dialog.supported() || saving || !name().trim()) return;
    saving = true;
    setBusy(true);
    try {
      await invoke('projects.snippets.save', { projectId: props.projectId, name: name().trim(), text: selected });
      if (!dialog.visible()) return;
      toast.success(t('desktop.projects.snippetHostSaved'));
      dialog.close();
    } catch (err) {
      if (!dialog.visible()) return;
      if (err instanceof HostFailure && err.code === 'FILE_ALREADY_EXISTS')
        setError(t('desktop.projects.snippetDuplicate'));
      else if (err instanceof HostFailure && err.details?.field === 'snippets')
        setError(t('desktop.projects.snippetFull'));
      else setError(formatError(err).message);
    } finally {
      saving = false;
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" class="project-ghost-btn" onClick={open}>
        {t('desktop.projects.saveSnippet')}
      </button>
      <Show when={dialog.visible()}>
        <Modal title={t('desktop.projects.saveSnippet')} onClose={dialog.close}>
          <form
            class="form"
            onSubmit={(e) => {
              e.preventDefault();
              void saveOnHost();
            }}
          >
            <label class="field">
              <span>{t('desktop.projects.colName')}</span>
              <input
                autofocus
                type="text"
                maxlength={PROJECT_SNIPPET_MAX_NAME}
                value={name()}
                disabled={busy()}
                onFocus={(e) => e.currentTarget.select()}
                onInput={(e) => {
                  setName(e.currentTarget.value);
                  setError('');
                }}
              />
            </label>
            <Show when={error()}>
              <p role="alert">{error()}</p>
            </Show>
            <div class="project-modal-actions">
              <Action disabled={busy()} onClick={dialog.close}>
                {t('common.action.cancel')}
              </Action>
              <Action disabled={busy()} onClick={saveHere}>
                {t('desktop.projects.snippetWindow')}
              </Action>
              <button
                class="project-neutral-cta"
                type="submit"
                disabled={busy() || !name().trim() || !dialog.supported()}
              >
                {t('desktop.projects.snippetOnHost')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>
    </>
  );
}

export function ProjectSnippetLibrary(props: Source & { close: () => void }) {
  const { t } = usePreferences();
  const dialog = createSnippetDialog(props);
  return (
    <Show when={dialog.supported()}>
      <button type="button" class="project-ghost-btn" onClick={dialog.open}>
        {t('desktop.projects.snippetLibrary')}
      </button>
      <Show when={dialog.visible()}>
        <SnippetBrowser {...props} dismiss={dialog.close} />
      </Show>
    </Show>
  );
}

function SnippetBrowser(props: Source & { close: () => void; dismiss: () => void }) {
  const { t, formatError } = usePreferences();
  const [rows, setRows] = createSignal<ProjectSnippet[]>([]);
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(true);
  const [filter, setFilter] = createSignal('');
  const [pending, setPending] = createSignal<string>();
  const editor = props.editor();
  const snapshot = editor?.state;
  const projectId = props.projectId;
  let active = true;
  let working = false;
  onCleanup(() => {
    active = false;
  });
  const matches = () => {
    const term = filter().trim().toLowerCase();
    return rows().filter((item) => item.name.toLowerCase().includes(term) || item.text.toLowerCase().includes(term));
  };
  async function update(remove?: string) {
    if (working || !active) return;
    working = true;
    setBusy(true);
    setError('');
    setPending(undefined);
    try {
      if (remove) {
        await invoke('projects.snippets.delete', { projectId, id: remove });
        if (!active) return;
        setRows((items) => items.filter((item) => item.id !== remove));
      } else {
        const result = await invoke<{ snippets: ProjectSnippet[] }>('projects.snippets.list', { projectId });
        if (active) setRows(result.snippets);
      }
    } catch (err) {
      if (active) {
        setRows([]);
        setError(formatError(err).message);
      }
    } finally {
      working = false;
      if (active) setBusy(false);
    }
  }
  onSettled(() => void update());
  function insert(item: ProjectSnippet) {
    if (
      !active ||
      working ||
      !snapshot ||
      !editor ||
      editor !== props.editor() ||
      !editor.dom.isConnected ||
      editor.state.readOnly ||
      snapshot.doc !== editor.state.doc ||
      !snapshot.selection.eq(editor.state.selection)
    ) {
      toast.info(t('desktop.projects.snippetInsertChanged'));
      props.dismiss();
      return;
    }
    const { from, to } = snapshot.selection.main;
    const text = editor.state.toText(item.text);
    editor.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      scrollIntoView: true,
      annotations: isolateHistory.of('full'),
    });
    warnAboutLiteralSnippet(t, item.text, props.relPath);
    props.dismiss();
    props.close();
    requestAnimationFrame(() => {
      if (editor.dom.isConnected) editor.focus();
    });
  }
  return (
    <Modal title={t('desktop.projects.snippetLibrary')} onClose={props.dismiss}>
      <div class="form">
        <div class="project-snippet-row">
          <label class="field" style={{ flex: '1' }}>
            <input
              type="search"
              autofocus
              placeholder={t('desktop.projects.snippetSearch')}
              aria-label={t('desktop.projects.snippetSearch')}
              value={filter()}
              onInput={(e) => {
                setFilter(e.currentTarget.value);
                setPending(undefined);
              }}
            />
          </label>
          <Action disabled={busy()} onClick={() => void update()}>
            {t('common.action.refresh')}
          </Action>
        </div>
        <Show when={busy()}>
          <span role="status">{t('desktop.projects.snippetLoading')}</span>
        </Show>
        <Show when={error()}>
          <span role="alert">{error()}</span>
        </Show>
        <Show when={!busy() && !error() && !matches().length}>
          <p class="project-conv-meta">
            {t(rows().length ? 'desktop.projects.searchNoResults' : 'desktop.projects.snippetEmpty')}
          </p>
        </Show>
        <div class="project-snippet-list">
          <For each={matches()}>
            {(item) => (
              <div class="project-snippet-row">
                <button type="button" class="project-snippet-preview" disabled={busy()} onClick={() => insert(item)}>
                  <strong>{item.name}</strong>
                  <span>{item.text}</span>
                </button>
                <Show
                  when={pending() === item.id}
                  fallback={
                    <button
                      type="button"
                      class="icon-button"
                      disabled={busy()}
                      aria-label={t('desktop.projects.snippetDeleteButton', { name: item.name })}
                      onClick={() => setPending(item.id)}
                    >
                      <Icon name="trash" size="xs" />
                    </button>
                  }
                >
                  <Action onClick={() => setPending(undefined)}>{t('common.action.cancel')}</Action>
                  <Action disabled={busy()} onClick={() => void update(item.id)}>
                    {t('desktop.projects.snippetConfirm')}
                  </Action>
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </Modal>
  );
}
