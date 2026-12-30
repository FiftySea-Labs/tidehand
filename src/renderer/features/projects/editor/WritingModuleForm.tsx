import { SelectMenu } from '../../../ui/SelectMenu';
import { Icon } from '../../../ui/icons';
import { parser } from '@lezer/markdown';
import {
  type ProjectSnippet,
  type ProjectSnippetField,
  validSnippetFields,
  PROJECT_SNIPPET_MAX_NAME,
  PROJECT_SNIPPET_MAX_TEXT,
} from '@tidehand/remote-protocol';
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { HostFailure, invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { toast } from '../../../ui/toast';
import type { DocumentMemory } from '../projectDocumentState';

export type ModuleDraft = Omit<ProjectSnippet, 'updatedAt' | 'id'> & { id?: string };
export function WritingModuleForm(props: {
  initial: ModuleDraft;
  memory?: DocumentMemory;
  projectId: string;
  advanced: boolean;
  close: () => void;
  saved?: (item: ProjectSnippet) => void;
}) {
  const { t, formatError } = usePreferences();
  const [base, setBase] = createSignal(props.initial);
  const [draft, setDraft] = createSignal(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [conflict, setConflict] = createSignal<ProjectSnippet>();
  let body: HTMLTextAreaElement | undefined;
  let active = true;
  let working = false;
  onCleanup(() => {
    active = false;
  });
  function patch(fields: Partial<ModuleDraft>) {
    setDraft({ ...draft(), ...fields });
    setError('');
  }
  function add() {
    if (!body) return;
    // A textarea always reports LF offsets, including for a CRLF source.
    const raw = draft().text;
    const pos = (offset: number) => {
      let cursor = 0;
      for (let i = 0; i < offset; i++) cursor += raw.startsWith('\r\n', cursor) ? 2 : 1;
      return cursor;
    };
    const from = pos(body.selectionStart),
      to = pos(body.selectionEnd);
    const name = raw.slice(from, to).trim();
    const fields = [...(draft().fields ?? []), { from, to, name, type: 'text' as const }].sort(
      (a, b) => a.from - b.from,
    );
    let protectedRange = false;
    parser.parse(raw).iterate({
      enter(n) {
        if (n.from < to && n.to > from && ['InlineCode', 'FencedCode', 'CodeBlock'].includes(n.name))
          protectedRange = true;
      },
    });
    if (protectedRange || !validSnippetFields(raw, fields)) return setError(t('desktop.projects.moduleRange'));
    patch({ fields });
  }
  function change(i: number, changes?: Partial<ProjectSnippetField>) {
    patch({ fields: draft().fields?.flatMap((f, j) => (i !== j ? [f] : changes ? [{ ...f, ...changes }] : [])) });
  }
  const valid = () =>
    !!draft().name.trim() && !!draft().text.trim() && validSnippetFields(draft().text, draft().fields ?? []);
  function saveHere() {
    if (!valid() || working || !props.memory) return;
    props.memory.saveSnippet(draft().text, draft());
    toast.success(t('desktop.projects.snippetSaved'));
    props.close();
  }
  async function save() {
    if (!valid() || working || !active || conflict() || draft().text.length > PROJECT_SNIPPET_MAX_TEXT) return;
    working = true;
    setBusy(true);
    setError('');
    const { projectId } = props;
    const { name, text, category, starred, fields, sourceRelPath } = draft();
    const { id, revision } = base();
    const data = { name: name.trim(), text };
    const structured = !!category || !!starred || !!fields?.length;
    const metadata = props.advanced
      ? {
          ...(structured || id ? { category: category ?? '', starred: !!starred, fields: fields ?? [] } : {}),
          ...(sourceRelPath && (text.includes('](') || text.includes('[[') || text.includes(']:'))
            ? { sourceRelPath }
            : {}),
        }
      : {};
    try {
      const result = await invoke<{ snippet: ProjectSnippet }>(
        id ? 'projects.snippets.update' : 'projects.snippets.save',
        id
          ? {
              projectId,
              id,
              expectedRevision: revision ?? 0,
              mutationId: crypto.randomUUID(),
              patch: { ...data, ...metadata },
            }
          : { projectId, ...data, ...metadata },
      );
      if (!active) return;
      window.dispatchEvent(new Event('tidehand:snippet-change'));
      props.saved?.(result.snippet);
      toast.success(t('desktop.projects.snippetHostSaved'));
      props.close();
    } catch (err) {
      if (!active) return;
      if (err instanceof HostFailure && err.code === 'FILE_ALREADY_EXISTS')
        setError(t('desktop.projects.snippetDuplicate'));
      else if (err instanceof HostFailure && err.details?.field === 'snippets')
        setError(t('desktop.projects.snippetFull'));
      else if (err instanceof HostFailure && err.code === 'FILE_CONFLICT') {
        setError(t('desktop.projects.moduleConflict'));
        const result = await invoke<{ snippets: ProjectSnippet[] }>('projects.snippets.list', { projectId }).catch(
          () => null,
        );
        if (active) setConflict(result?.snippets.find((item) => item.id === id));
      } else setError(formatError(err).message);
    } finally {
      working = false;
      if (active) setBusy(false);
    }
  }
  return (
    <Modal title={t('desktop.projects.saveSnippet')} preventDismiss={busy()} onClose={props.close}>
      <form
        class="form project-writing-form"
        onKeyDown={(e) => {
          if (
            props.memory &&
            e.key === 'Enter' &&
            !e.isComposing &&
            e.target instanceof HTMLInputElement &&
            e.target.type === 'text'
          ) {
            e.preventDefault();
            saveHere();
          }
        }}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label class="field">
          <span>{t('desktop.projects.colName')}</span>
          <input
            autofocus
            type="text"
            maxlength={PROJECT_SNIPPET_MAX_NAME}
            value={draft().name}
            disabled={busy()}
            onFocus={(e) => e.currentTarget.select()}
            onInput={(e) => patch({ name: e.currentTarget.value })}
          />
        </label>
        <label class="field">
          <span>{t('desktop.projects.moduleBody')}</span>
          <textarea
            ref={body}
            maxlength={PROJECT_SNIPPET_MAX_TEXT}
            disabled={busy()}
            value={draft().text}
            onInput={(e) => {
              const reset = draft().fields?.length;
              patch({ text: e.currentTarget.value, fields: [] });
              if (reset) setError(t('desktop.projects.moduleReset'));
            }}
          />
        </label>
        <Show when={props.advanced}>
          <div class="project-writing-row project-writing-meta">
            <label class="field">
              <span>{t('desktop.projects.moduleCategory')}</span>
              <input
                maxlength={80}
                disabled={busy()}
                value={draft().category ?? ''}
                onInput={(e) => patch({ category: e.currentTarget.value })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                disabled={busy()}
                checked={draft().starred ?? false}
                onChange={(e) => patch({ starred: e.currentTarget.checked })}
              />{' '}
              {t('desktop.projects.moduleStar')}
            </label>
            <Action disabled={busy()} onClick={add}>
              {t('desktop.projects.moduleAdd')}
            </Action>
          </div>
          <For each={(draft().fields ?? []).map((_, i) => i)}>
            {(i) => {
              const field = () => draft().fields![i]!;
              return (
                <div class="project-writing-row">
                  <label class="field">
                    <input
                      maxlength={80}
                      disabled={busy()}
                      aria-label={t('desktop.projects.colName')}
                      value={field().name}
                      onInput={(e) => change(i, { name: e.currentTarget.value })}
                    />
                  </label>
                  <SelectMenu
                    disabled={busy()}
                    ariaLabel={t('desktop.projects.moduleKind')}
                    value={field().type}
                    onChange={(value) => change(i, { type: value as ProjectSnippetField['type'] })}
                    options={[
                      { value: 'text', label: t('desktop.projects.moduleText') },
                      { value: 'date', label: t('desktop.projects.moduleDate') },
                      { value: 'title', label: t('desktop.projects.moduleTitle') },
                      { value: 'author', label: t('desktop.projects.moduleAuthor') },
                    ]}
                  />
                  <label class="field">
                    <input
                      maxlength={512}
                      disabled={busy()}
                      placeholder={t('desktop.projects.moduleDefault')}
                      value={field().defaultValue ?? ''}
                      onInput={(e) => change(i, { defaultValue: e.currentTarget.value || undefined })}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy()}
                      checked={field().required ?? false}
                      onChange={(e) => change(i, { required: e.currentTarget.checked })}
                    />{' '}
                    {t('desktop.projects.moduleRequired')}
                  </label>
                  <button
                    type="button"
                    class="icon-button"
                    disabled={busy()}
                    aria-label={t('common.action.delete')}
                    onClick={() => change(i)}
                  >
                    <Icon name="trash" size="sm" />
                  </button>
                </div>
              );
            }}
          </For>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <Show when={conflict()}>
          {(row) => (
            <div>
              <strong>{row().name}</strong>
              <div class="project-writing-preview">{row().text}</div>
              <Action
                onClick={() => {
                  setBase(row());
                  setDraft(row());
                  setConflict(undefined);
                  setError('');
                }}
              >
                {t('common.action.refresh')}
              </Action>
            </div>
          )}
        </Show>
        <div class="project-modal-actions">
          <Action disabled={busy()} onClick={props.close}>
            {t('common.action.cancel')}
          </Action>
          <Show when={props.memory}>
            <Action disabled={busy() || !valid()} onClick={saveHere}>
              {t('desktop.projects.snippetWindow')}
            </Action>
          </Show>
          <Show when={base().id}>
            <Action
              disabled={busy()}
              onClick={() => {
                setBase({ ...base(), id: undefined });
                setConflict(undefined);
                patch({ name: '' });
              }}
            >
              {t('desktop.projects.moduleCopy')}
            </Action>
          </Show>
          <button
            type="submit"
            class="project-neutral-cta"
            disabled={busy() || !valid() || !!conflict() || draft().text.length > PROJECT_SNIPPET_MAX_TEXT}
          >
            {t('desktop.projects.snippetOnHost')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
