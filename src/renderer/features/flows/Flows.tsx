import { createSignal, For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, PageHead, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { exampleRuns } from '../operations/examples';
import type { ExampleFlow } from './examples';
import { FlowAvatar } from './FlowAvatar';

export function FlowCatalog(props: { flows: readonly ExampleFlow[]; onNew: () => void }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'active' | 'archived'>('active');
  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.flows')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newFlow')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.flows')}
        items={[
          { value: 'active', label: t('desktop.base.active') },
          { value: 'archived', label: t('desktop.base.archived') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Show
        when={tab() === 'active' && props.flows.length}
        fallback={
          <Empty
            icon="checklist"
            label={t(tab() === 'active' ? 'desktop.base.noFlows' : 'desktop.base.noArchivedFlows')}
          />
        }
      >
        <div class="entry-list">
          <For each={props.flows}>
            {(flow) => (
              <a class="entry" href={href(`flows/${flow.id}`)}>
                <FlowAvatar flow={{ id: flow.id, name: t(flow.name) }} size="medium" />
                <span class="entry-copy">
                  <strong>{t(flow.name)}</strong>
                  <span>{t(flow.goal)}</span>
                </span>
                <span class="entry-trailing">
                  {(() => {
                    const lastStatus = exampleRuns.find((run) => run.id === flow.lastRun)?.status;
                    return lastStatus ? t(`desktop.base.${lastStatus}`) : t('desktop.base.noRecentRun');
                  })()}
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
      <Field label={t('desktop.base.name')} value={props.flow && t(props.flow.name)} />
      <Field label={t('desktop.base.goal')} multiline value={props.flow && t(props.flow.goal)} />
      <Field label={t('desktop.base.steps')} multiline value={props.flow?.steps.map(t).join('\n')} />
      <Field label={t('desktop.base.inputs')} value={props.flow && t(props.flow.input)} />
      <Field label={t('desktop.base.output')} value={props.flow && t(props.flow.output)} />
      <div class="field">
        <span>{t('desktop.base.model')}</span>
        <SelectMenu
          value="default"
          onChange={() => {}}
          options={[{ value: 'default', label: t('desktop.base.inheritDefault') }]}
          ariaLabel={t('desktop.base.model')}
        />
      </div>
    </PreviewForm>
  );
}
