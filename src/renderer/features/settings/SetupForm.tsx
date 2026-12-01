import { createSignal, Match, Show, Switch } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, PreviewForm } from '../../ui/components';

export type SetupKind = 'models' | 'routes' | 'skills' | 'mcp' | 'channels' | 'permissions';

export function SetupForm(props: { kind: SetupKind }) {
  const { t } = usePreferences();
  const [provider, setProvider] = createSignal<'codex' | 'pi'>('codex');
  const [routeType, setRouteType] = createSignal<'byModel' | 'byProvider'>('byModel');
  return (
    <PreviewForm>
      <Switch>
        <Match when={props.kind === 'models'}>
          <div class="field">
            <span>{t('provider')}</span>
            <ChoiceGroup
              label={t('provider')}
              items={[
                { value: 'codex', label: t('codex') },
                { value: 'pi', label: t('pi') },
              ]}
              value={provider()}
              onChange={setProvider}
            />
          </div>
          <Field label={t('name')} />
          <Show when={provider() === 'pi'}>
            <Field label={t('endpoint')} type="url" />
            <Field label={t('modelId')} />
          </Show>
        </Match>
        <Match when={props.kind === 'routes'}>
          <Field label={t('name')} />
          <div class="field">
            <span>{t('routeType')}</span>
            <ChoiceGroup
              label={t('routeType')}
              items={[
                { value: 'byModel', label: t('byModel') },
                { value: 'byProvider', label: t('byProvider') },
              ]}
              value={routeType()}
              onChange={setRouteType}
            />
          </div>
          <Show when={routeType() === 'byProvider'}>
            <Field label={t('modelId')} />
          </Show>
          <label class="field">
            <span>{t('candidates')}</span>
            <select disabled>
              <option>{t('noConnections')}</option>
            </select>
          </label>
          <div>
            <Action disabled>{t('previewRouting')}</Action>
          </div>
        </Match>
        <Match when={props.kind === 'skills'}>
          <Field label={t('path')} />
        </Match>
        <Match when={props.kind === 'mcp'}>
          <Field label={t('name')} />
          <Field label={t('command')} />
          <Field label={t('arguments')} multiline />
        </Match>
        <Match when={props.kind === 'channels'}>
          <Field label={t('name')} />
        </Match>
        <Match when={props.kind === 'permissions'}>
          <Field label={t('path')} />
        </Match>
      </Switch>
    </PreviewForm>
  );
}
