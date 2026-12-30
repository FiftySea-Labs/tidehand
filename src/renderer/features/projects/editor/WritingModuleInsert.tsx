import type { EditorView } from '@codemirror/view';
import { markdownTransferTargets, planMarkdownTransfer } from '@tidehand/composer-kit';
import { fillProjectSnippet, snippetContext, type ProjectSnippet } from '@tidehand/remote-protocol';
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { inspectMarkdownSelection } from '../../../../shared/markdown-selection';
import { usePreferences } from '../../../i18n/preferences';
import { Modal, Action } from '../../../ui/components';
import { toast } from '../../../ui/toast';
import { checkTransferPaths } from './project-markdown-transfer';
import { insertWritingModule } from './snippet-fields';

export function createModuleInsert() {
  const { t } = usePreferences();
  const [prompt, setPrompt] = createSignal<{
    item: ProjectSnippet;
    values: string[];
    confirm: (values: string[]) => void;
    cancel: () => void;
  }>();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  function insert(opts: {
    editor: EditorView;
    projectId: string;
    relPath: string;
    item: ProjectSnippet;
    from: number;
    to: number;
    current: () => boolean;
    done?: () => void;
  }) {
    const { editor, item, from, to, projectId, relPath } = opts;
    const snapshot = editor.state;
    const context = snippetContext(relPath);
    const current = () =>
      !disposed &&
      opts.current() &&
      !editor.state.readOnly &&
      editor.dom.isConnected &&
      editor.state.doc === snapshot.doc &&
      editor.state.selection.eq(snapshot.selection);
    const finish = async (values?: string[]) => {
      setPrompt(undefined);
      const filled = fillProjectSnippet(item, { ...context, values });
      if (!filled) return toast.info(t('desktop.projects.moduleRange'));
      if (filled.missing.length) {
        setPrompt({
          item,
          values: filled.cursors.map((f) => filled.text.slice(f.from, f.to)),
          confirm: finish,
          cancel: () => {
            setPrompt(undefined);
            editor.focus();
          },
        });
        return;
      }
      const source = item.sourceRelPath;
      if (source !== relPath) {
        const selection = inspectMarkdownSelection(filled.text);
        const paths = source ? markdownTransferTargets(source, selection) : [];
        const readablePaths = paths.length ? await checkTransferPaths(projectId, paths, current) : new Set<string>();
        if (!current()) return;
        const plan = planMarkdownTransfer(source, relPath, selection, { readablePaths });
        if (
          plan.unresolved.length ||
          plan.changes.some((change) => filled.cursors.some((c) => c.from < change.to && c.to > change.from))
        ) {
          toast.info(t('desktop.projects.transferSnippet'));
        } else {
          const map = (offset: number) =>
            plan.changes.reduce((v, c) => (c.to <= offset ? v + c.insert.length - (c.to - c.from) : v), offset);
          filled.text = plan.body;
          filled.cursors = filled.cursors.map((c) => ({ ...c, from: map(c.from), to: map(c.to) }));
        }
      }
      if (!current()) return;
      insertWritingModule(editor, from, to, filled);
      opts.done?.();
      requestAnimationFrame(() => {
        if (editor.dom.isConnected) editor.focus();
      });
    };
    void finish();
  }
  function Prompt() {
    return (
      <Show when={prompt()}>
        {(p) => (
          <Modal title={p().item.name} onClose={p().cancel}>
            <form
              class="form project-writing-form"
              onSubmit={(e) => {
                e.preventDefault();
                p().confirm(p().values);
              }}
            >
              <For each={p().item.fields}>
                {(field, i) => (
                  <label class="field">
                    {field.name}
                    <input
                      type={field.type === 'date' ? 'date' : 'text'}
                      required={field.required}
                      value={p().values[i()]}
                      onInput={(e) => {
                        p().values[i()] = e.currentTarget.value;
                      }}
                    />
                  </label>
                )}
              </For>
              <div class="project-modal-actions">
                <Action onClick={p().cancel}>{t('common.action.cancel')}</Action>
                <button type="submit" class="project-neutral-cta">
                  {t('desktop.projects.moduleInsert')}
                </button>
              </div>
            </form>
          </Modal>
        )}
      </Show>
    );
  }
  return { insert, Prompt };
}
