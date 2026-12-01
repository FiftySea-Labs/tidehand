import { createSignal, For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, PageHead, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { exampleRuns } from '../operations/examples';
import type { ExampleFlow } from './examples';

export function FlowCatalog(props: { flows: readonly ExampleFlow[]; onNew: () => void }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'active' | 'archived'>('active');
  return (
    <section class="page">
      <PageHead
        title={t('flows')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('newFlow')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('flows')}
        items={[
          { value: 'active', label: t('active') },
          { value: 'archived', label: t('archived') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Show
        when={tab() === 'active' && props.flows.length}
        fallback={<Empty icon="checklist" label={t(tab() === 'active' ? 'noFlows' : 'noArchivedFlows')} />}
      >
        <div class="entry-list">
          <For each={props.flows}>
            {(flow) => (
              <a class="entry" href={href(`flows/${flow.id}`)}>
                <span class="item-mark">
                  <Icon name="checklist" />
                </span>
                <span class="entry-copy">
                  <strong>{t(flow.name)}</strong>
                  <span>{t(flow.goal)}</span>
                </span>
                <span class="entry-trailing">
                  {t(exampleRuns.find((run) => run.id === flow.lastRun)?.status ?? 'noRecentRun')}
                </span>
                <Icon name="next" />
              </a>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

export function FlowForm(props: { flow?: ExampleFlow }) {
  const { t } = usePreferences();
  return (
    <PreviewForm>
      <Field label={t('name')} value={props.flow && t(props.flow.name)} />
      <Field label={t('goal')} multiline value={props.flow && t(props.flow.goal)} />
      <Field label={t('steps')} multiline value={props.flow?.steps.map(t).join('\n')} />
      <Field label={t('inputs')} value={props.flow && t(props.flow.input)} />
      <Field label={t('output')} value={props.flow && t(props.flow.output)} />
      <label class="field">
        <span>{t('model')}</span>
        <select>
          <option>{t('inheritDefault')}</option>
        </select>
      </label>
    </PreviewForm>
  );
}
