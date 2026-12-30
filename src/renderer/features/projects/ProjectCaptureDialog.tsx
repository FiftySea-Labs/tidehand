import { inspectMarkdownSelection } from '../../../shared/markdown-selection';
import { ProjectTransferDialog } from './editor/ProjectTransferDialog';
import { supportsReceipts } from './project-operation-feedback';
import { invoke } from '../../app/host';
import { createSignal, For, Show, type Setter } from 'solid-js';
import type { ProjectQuickAction } from '../../../shared/projects';
import { resolveScenarioPackLabel } from '../../../shared/scenario-packs';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';

export interface ProjectCaptureState {
  title: string;
  targetDir: string;
  text: string;
  body?: string;
  duplicate?: boolean;
  existingPath?: string;
  templateId?: string;
  captureMode?: ProjectQuickAction['captureMode'];
  targetPathTemplate?: string;
  fields?: NonNullable<ProjectQuickAction['fields']>;
  fieldValues: Record<string, string>;
}

export function ProjectCaptureDialog(props: {
  value: ProjectCaptureState;
  projectId?: string;
  canWrite?: boolean;
  onUpdated?: () => void;
  onOpen?: (path: string) => void;
  saving: boolean;
  onChange: Setter<ProjectCaptureState | undefined>;
  onSubmit: (event: Event) => Promise<void>;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const titleOnly = () => remote.isRemote() && !remote.activeHost()?.capabilities?.includes('project-template-body-v1');
  const [preview, setPreview] = createSignal<string>();
  const [append, setAppend] = createSignal<ProjectCaptureState>();
  const inspect = async () => {
    const state = props.value;
    if (!props.projectId || !state.existingPath) return;
    try {
      const file = await invoke<{ content?: string }>('projects.files.read', {
        projectId: props.projectId,
        relPath: state.existingPath,
      });
      if (props.value === state) setPreview(file.content ?? '');
    } catch {
      toast.info(t('desktop.projects.moduleUnavailable'));
    }
  };
  return (
    <>
      <Show when={append()}>
        {(entry) => (
          <ProjectTransferDialog
            source={{
              projectId: props.projectId!,
              selection: inspectMarkdownSelection(entry().body ?? ''),
              target: entry().existingPath,
              canManage: false,
              current: () => props.value === entry() && !!props.canWrite,
              close: () => setAppend(undefined),
              complete: () => {
                props.onUpdated?.();
                props.onChange(undefined);
              },
              open: (path) => props.onOpen?.(path),
            }}
          />
        )}
      </Show>
      <Show when={!append()}>
        <Modal
          title={props.value.title}
          preventDismiss={props.saving}
          onClose={() => {
            if (!props.saving) props.onChange(undefined);
          }}
        >
          <form class="preview-form" onSubmit={(e) => void props.onSubmit(e)}>
            <Show
              when={(props.value.fields?.length ?? 0) > 0}
              fallback={
                <Show
                  when={props.value.templateId}
                  fallback={
                    <textarea
                      class="project-editor-textarea"
                      style={{ 'min-height': '140px' }}
                      placeholder={t('desktop.projects.capturePlaceholder')}
                      value={props.value.text}
                      onInput={(e) =>
                        props.onChange((cur) => (cur ? { ...cur, text: e.currentTarget.value } : undefined))
                      }
                    />
                  }
                >
                  <input
                    class="field-input"
                    required
                    type="text"
                    disabled={props.saving}
                    placeholder={
                      props.value.templateId === 'novel-chapter'
                        ? t('desktop.projects.chapterName')
                        : t('desktop.projects.templateName')
                    }
                    value={props.value.text}
                    onInput={(e) => {
                      setPreview(undefined);
                      const text = e.currentTarget.value;
                      props.onChange((cur) => (cur ? { ...cur, text, duplicate: false } : cur));
                    }}
                    onPaste={(e) => {
                      const raw = e.clipboardData?.getData('text/plain').trim();
                      if (!raw || !/[\r\n]/.test(raw)) return;
                      e.preventDefault();
                      if (titleOnly()) {
                        toast.info(t('desktop.projects.templateRemoteTitle'));
                        return;
                      }
                      const [title, ...rest] = raw.split(/\r\n?|\n/);
                      const input = e.currentTarget;
                      const next =
                        input.value.slice(0, input.selectionStart ?? 0) +
                        title +
                        input.value.slice(input.selectionEnd ?? input.value.length);
                      props.onChange((cur) =>
                        cur
                          ? {
                              ...cur,
                              text: next,
                              duplicate: false,
                              body: [cur.body, rest.join('\n').trim()].filter(Boolean).join('\n\n'),
                            }
                          : cur,
                      );
                    }}
                  />
                  <Show when={!titleOnly()}>
                    <textarea
                      class="field-input"
                      rows={6}
                      disabled={props.saving}
                      placeholder={t('desktop.projects.templateBody')}
                      value={props.value.body ?? ''}
                      onInput={(e) => {
                        const body = e.currentTarget.value;
                        props.onChange((cur) => (cur ? { ...cur, body } : cur));
                      }}
                    />
                  </Show>
                </Show>
              }
            >
              <For each={props.value.fields ?? []}>
                {(field) => {
                  const fieldLabel = () => resolveScenarioPackLabel(language(), field.labelKey, field.label);
                  return (
                    <div class="field">
                      <span class="field-label">{fieldLabel()}</span>
                      <Show
                        when={field.type === 'select' && (field.options?.length ?? 0) > 0}
                        fallback={
                          <Show
                            when={field.type === 'textarea'}
                            fallback={
                              <input
                                class="field-input"
                                type={field.type === 'date' ? 'date' : field.type === 'number' ? 'number' : 'text'}
                                required={field.required}
                                value={props.value.fieldValues[field.key] ?? ''}
                                onInput={(e) => {
                                  const val = e.currentTarget.value;
                                  props.onChange((cur) =>
                                    cur ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } } : undefined,
                                  );
                                }}
                              />
                            }
                          >
                            <textarea
                              class="project-editor-textarea"
                              style={{ 'min-height': '100px' }}
                              required={field.required}
                              value={props.value.fieldValues[field.key] ?? ''}
                              onInput={(e) => {
                                const val = e.currentTarget.value;
                                props.onChange((cur) =>
                                  cur ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } } : undefined,
                                );
                              }}
                            />
                          </Show>
                        }
                      >
                        <SelectMenu
                          value={props.value.fieldValues[field.key] ?? ''}
                          options={(field.options ?? []).map((opt) => ({ value: opt, label: opt }))}
                          ariaLabel={fieldLabel()}
                          onChange={(val) => {
                            props.onChange((cur) =>
                              cur ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } } : undefined,
                            );
                          }}
                        />
                      </Show>
                    </div>
                  );
                }}
              </For>
            </Show>
            <Show when={props.value.duplicate}>
              <div role="alert">{t('desktop.projects.templateDuplicate')}</div>
            </Show>
            <Show when={props.value.duplicate && props.value.existingPath && preview() !== undefined}>
              <div class="project-writing-preview">{preview()}</div>
            </Show>
            <div class="project-modal-actions">
              <Action
                disabled={props.saving}
                onClick={() => {
                  if (!props.saving) props.onChange(undefined);
                }}
              >
                {t('desktop.projects.cancelEdit')}
              </Action>
              <Show when={props.value.duplicate && props.value.existingPath && props.projectId}>
                <Action onClick={() => void inspect()}>{t('desktop.projects.modulePreview')}</Action>
                <Show when={props.canWrite && supportsReceipts(remote) && props.value.body?.trim()}>
                  <Action onClick={() => setAppend(props.value)}>{t('desktop.projects.moduleAppend')}</Action>
                </Show>
              </Show>
              <button
                type="submit"
                class="project-neutral-cta"
                disabled={
                  (props.value.fields?.length ?? 0) > 0
                    ? (props.value.fields ?? []).some(
                        (f) => f.required && !(props.value.fieldValues[f.key] ?? '').trim(),
                      )
                    : props.saving ||
                      !props.value.text.trim() ||
                      Boolean(props.value.duplicate && props.value.body?.trim())
                }
              >
                {t('desktop.projects.saveFile')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>
    </>
  );
}
