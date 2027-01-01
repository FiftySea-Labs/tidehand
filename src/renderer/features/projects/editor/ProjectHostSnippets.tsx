import { builtinWritingModule, rankWritingModules } from '@tidehand/composer-kit';
import { WritingModuleForm, type ModuleDraft } from './WritingModuleForm';
import { createModuleInsert } from './WritingModuleInsert';
import type { EditorView } from '@codemirror/view';
import {
  buildEffectiveAclSignature,
  PROJECT_SNIPPETS_CAPABILITY,
  PROJECT_SNIPPET_MAX_NAME,
  PROJECT_SNIPPETS_V2,
  type ProjectSnippet,
} from '@tidehand/remote-protocol';
import { createEffect, createSignal, For, onCleanup, onSettled, Show } from 'solid-js';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { createKeyedEffect } from '../../../ui/reactivity';
import { toast } from '../../../ui/toast';

import type { DocumentMemory } from '../projectDocumentState';

interface Source {
  editor: () => EditorView | undefined;
  projectId: string;
  relPath: string;
  memory?: DocumentMemory;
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
  return {
    supported,
    visible,
    open,
    close,
    advanced: () => !remote.isRemote() || !!remote.activeHost()?.capabilities?.includes(PROJECT_SNIPPETS_V2),
  };
}

export function ProjectSnippetSave(
  props: Source & {
    headless?: boolean;
    register?: (saveSnippet?: () => void) => void;
  },
) {
  const { t } = usePreferences();
  const dialog = createSnippetDialog(props);
  const [initial, setInitial] = createSignal<ModuleDraft>();
  function open() {
    const editor = props.editor();
    if (!editor || editor.state.readOnly) return;
    const { from, to } = editor.state.selection.main;
    const text = editor.state.sliceDoc(from, to);
    if (!text.trim()) return;
    if (!dialog.supported()) {
      if (!props.memory) return;
      props.memory.saveSnippet(text, { sourceRelPath: props.relPath });
      toast.success(t('desktop.projects.snippetSaved'));
      return;
    }
    const name = (/^#{1,6}\s+(.+)$/m.exec(text)?.[1] ?? text.trim().split(/[\r\n]/)[0]!).slice(
      0,
      PROJECT_SNIPPET_MAX_NAME,
    );
    setInitial({ name, text, sourceRelPath: props.relPath });
    dialog.open();
  }
  onSettled(() => {
    props.register?.(open);
    return () => props.register?.(undefined);
  });
  return (
    <>
      <Show when={!props.headless}>
        <button type="button" class="project-ghost-btn" onClick={open}>
          {t('desktop.projects.saveSnippet')}
        </button>
      </Show>
      <Show when={dialog.visible() && initial()}>
        {(item) => (
          <WritingModuleForm
            initial={item()}
            projectId={props.projectId}
            advanced={dialog.advanced()}
            memory={props.memory}
            close={dialog.close}
          />
        )}
      </Show>
    </>
  );
}

export function ProjectSnippetLibrary(
  props: Source & { close: () => void; headless?: boolean; register?: (openLibrary?: () => void) => void },
) {
  const { t } = usePreferences();
  const dialog = createSnippetDialog(props);
  createEffect(
    () => Boolean(dialog.supported()),
    (isSupported) => {
      props.register?.(isSupported ? () => dialog.open() : undefined);
    },
  );
  onCleanup(() => props.register?.(undefined));
  return (
    <Show when={dialog.supported()}>
      <Show when={!props.headless}>
        <button type="button" class="project-ghost-btn" onClick={dialog.open}>
          {t('desktop.projects.snippetLibrary')}
        </button>
      </Show>
      <Show when={dialog.visible()}>
        <SnippetBrowser {...props} advanced={dialog.advanced()} dismiss={dialog.close} />
      </Show>
    </Show>
  );
}

function SnippetBrowser(props: Source & { close: () => void; dismiss: () => void; advanced: boolean }) {
  const { t, formatError } = usePreferences();
  const insertion = createModuleInsert();
  const [editing, setEditing] = createSignal<ModuleDraft>();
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
  const matches = () => rankWritingModules(rows(), filter(), props.memory?.recentModules());
  async function update(remove?: string) {
    if (working || !active) return;
    working = true;
    setBusy(true);
    setError('');
    setPending(undefined);
    try {
      if (remove) {
        const rev = rows().find((item) => item.id === remove)?.revision;
        await invoke('projects.snippets.delete', {
          projectId,
          id: remove,
          expectedRevision: rev ?? 0,
        });
        window.dispatchEvent(new Event('tidehand:snippet-change'));
        if (!active) return;
        setRows((items) => items.filter((item) => item.id !== remove));
      } else {
        const result = await invoke<{ snippets: ProjectSnippet[] }>('projects.snippets.list', { projectId });
        if (active) {
          setRows(result.snippets);
          window.dispatchEvent(new Event('tidehand:snippet-change'));
        }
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
    insertion.insert({
      item,
      editor,
      projectId,
      relPath: props.relPath,
      from,
      to,
      current: () => active && editor === props.editor(),
      done: () => {
        props.memory?.usedModule(item.id);
        props.dismiss();
        props.close();
      },
    });
  }
  return (
    <>
      <insertion.Prompt />
      <Show when={editing()}>
        {(item) => (
          <WritingModuleForm
            advanced={props.advanced}
            initial={item()}
            projectId={projectId}
            close={() => setEditing(undefined)}
            saved={() => void update()}
          />
        )}
      </Show>
      <Show when={!editing()}>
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
            <Show when={props.advanced}>
              <details>
                <summary class="project-conv-meta">
                  {t('desktop.projects.moduleCopy')} · {t('desktop.projects.moduleBuiltIn')}
                </summary>
                <div class="project-writing-row">
                  <For each={[t('desktop.projects.meetingSnippet'), t('desktop.projects.excerptSnippet')]}>
                    {(value) => {
                      const item = builtinWritingModule(value, '');
                      return (
                        <button type="button" class="project-ghost-btn" onClick={() => setEditing(item)}>
                          {item.name}
                        </button>
                      );
                    }}
                  </For>
                </div>
              </details>
            </Show>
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
                    <button
                      type="button"
                      class="project-snippet-preview"
                      disabled={busy()}
                      onClick={() => insert(item)}
                    >
                      <strong>
                        <Show when={item.starred}>
                          <Icon name="star" size="xs" filled class="project-snippet-star" />
                        </Show>
                        {item.name}
                        {item.category ? ' · ' + item.category : ''}
                      </strong>
                      <span>{item.text}</span>
                    </button>
                    <Show when={props.advanced && pending() !== item.id}>
                      <Action disabled={busy()} onClick={() => setEditing(item)}>
                        {t('desktop.projects.moduleEdit')}
                      </Action>
                    </Show>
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
      </Show>
    </>
  );
}
