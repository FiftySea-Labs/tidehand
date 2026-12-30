import { For, Show, type Setter } from 'solid-js';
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
  templateId?: string;
  captureMode?: ProjectQuickAction['captureMode'];
  targetPathTemplate?: string;
  fields?: NonNullable<ProjectQuickAction['fields']>;
  fieldValues: Record<string, string>;
}

export function ProjectCaptureDialog(props: {
  value: ProjectCaptureState;
  saving: boolean;
  onChange: Setter<ProjectCaptureState | undefined>;
  onSubmit: (event: Event) => Promise<void>;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  return (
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
                  onInput={(e) => props.onChange((cur) => (cur ? { ...cur, text: e.currentTarget.value } : undefined))}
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
                  const text = e.currentTarget.value;
                  props.onChange((cur) => (cur ? { ...cur, text, duplicate: false } : cur));
                }}
                onPaste={(e) => {
                  const raw = e.clipboardData?.getData('text/plain').trim();
                  if (!raw || !/[\r\n]/.test(raw)) return;
                  e.preventDefault();
                  if (remote.isRemote()) {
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
              <Show when={!remote.isRemote()}>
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
        <div class="project-modal-actions">
          <Action
            disabled={props.saving}
            onClick={() => {
              if (!props.saving) props.onChange(undefined);
            }}
          >
            {t('desktop.projects.cancelEdit')}
          </Action>
          <button
            type="submit"
            class="project-neutral-cta"
            disabled={
              (props.value.fields?.length ?? 0) > 0
                ? (props.value.fields ?? []).some((f) => f.required && !(props.value.fieldValues[f.key] ?? '').trim())
                : props.saving || !props.value.text.trim() || Boolean(props.value.duplicate && props.value.body?.trim())
            }
          >
            {t('desktop.projects.saveFile')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
