import { createSignal, Match, Show, Switch } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, PreviewForm } from '../../ui/components';
import { SelectMenu } from '../../ui/SelectMenu';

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
            <span>{t('desktop.base.provider')}</span>
            <ChoiceGroup
              label={t('desktop.base.provider')}
              items={[
                { value: 'codex', label: t('desktop.base.codex') },
                { value: 'pi', label: t('desktop.base.pi') },
              ]}
              value={provider()}
              onChange={setProvider}
            />
          </div>
          <Field label={t('desktop.base.name')} />
          <Show when={provider() === 'pi'}>
            <Field label={t('desktop.base.endpoint')} type="url" />
            <Field label={t('desktop.base.modelId')} />
          </Show>
        </Match>
        <Match when={props.kind === 'routes'}>
          <Field label={t('desktop.base.name')} />
          <div class="field">
            <span>{t('desktop.base.routeType')}</span>
            <ChoiceGroup
              label={t('desktop.base.routeType')}
              items={[
                { value: 'byModel', label: t('desktop.base.byModel') },
                { value: 'byProvider', label: t('desktop.base.byProvider') },
              ]}
              value={routeType()}
              onChange={setRouteType}
            />
          </div>
          <Show when={routeType() === 'byProvider'}>
            <Field label={t('desktop.base.modelId')} />
          </Show>
          <div class="field">
            <span>{t('desktop.base.candidates')}</span>
            <SelectMenu
              value="none"
              onChange={() => {}}
              disabled
              options={[{ value: 'none', label: t('desktop.base.noConnections') }]}
              ariaLabel={t('desktop.base.candidates')}
            />
          </div>
          <div>
            <Action disabled>{t('desktop.base.previewRouting')}</Action>
          </div>
        </Match>
        <Match when={props.kind === 'skills'}>
          <Field label={t('desktop.base.path')} />
        </Match>
        <Match when={props.kind === 'mcp'}>
          <Field label={t('desktop.base.name')} />
          <Field label={t('desktop.base.command')} />
          <Field label={t('desktop.base.arguments')} multiline />
        </Match>
        <Match when={props.kind === 'channels'}>
          <Field label={t('desktop.base.name')} />
        </Match>
        <Match when={props.kind === 'permissions'}>
          <Field label={t('desktop.base.path')} />
        </Match>
      </Switch>
    </PreviewForm>
  );
}
