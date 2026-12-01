import { For } from 'solid-js';
import { createHostAction, invoke } from '../app/host';
import { usePreferences } from '../i18n/preferences';
import { Action, Field } from './components';
import { ErrorNotice } from './live';

export function LocalPathField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  choices: ('file' | 'directory')[];
  required?: boolean;
  placeholder?: string;
}) {
  const { i18nT } = usePreferences();
  const pick = createHostAction();
  return (
    <div class="path-field">
      <Field
        label={props.label}
        value={props.value}
        onInput={props.onChange}
        required={props.required}
        placeholder={props.placeholder}
      />
      <div class="live-actions">
        <For each={props.choices}>
          {(kind) => (
            <Action
              disabled={pick.pending()}
              onClick={() =>
                void pick.execute(
                  () => invoke<string | undefined>('files.select', { kind }),
                  (path) => {
                    if (path) props.onChange(path);
                  },
                )
              }
            >
              {kind === 'directory' ? i18nT('desktop.flows.chooseFolder') : i18nT('desktop.flows.chooseFile')}
            </Action>
          )}
        </For>
      </div>
      <ErrorNotice error={pick.error()} />
    </div>
  );
}
