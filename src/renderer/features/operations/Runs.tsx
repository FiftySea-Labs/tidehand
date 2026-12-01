import { createSignal, For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { RunEntry } from './RunEntry';
import type { ExampleRun } from './examples';

export function RunList(props: { runs: readonly ExampleRun[] }) {
  const { t } = usePreferences();
  return (
    <section class="page">
      <PageHead title={t('desktop.base.runs')} />
      <Show when={props.runs.length} fallback={<Empty icon="clock" label={t('desktop.base.noRuns')} />}>
        <div class="entry-list">
          <For each={props.runs}>{(run) => <RunEntry run={run} />}</For>
        </div>
      </Show>
    </section>
  );
}

export function RunDetail(props: { run: ExampleRun }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'result' | 'context' | 'execution'>('result');
  return (
    <section class="page">
      <a class="breadcrumb" href={href('runs')}>
        <Icon name="back" />
        {t('desktop.base.runs')}
      </a>
      <PageHead
        title={t(props.run.name)}
        actions={
          <Action icon="play" disabled>
            {t('desktop.base.run')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.runDetails')}
        items={[
          { value: 'result', label: t('desktop.base.result') },
          { value: 'context', label: t('desktop.base.context') },
          { value: 'execution', label: t('desktop.base.execution') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <div class="page-sections">
        <Show when={tab() === 'result'}>
          <RunResult run={props.run} />
        </Show>
        <Show when={tab() === 'context'}>
          <section>
            <KeyValues
              items={[
                [t('desktop.base.context'), t('desktop.base.isolatedContext')],
                [t('desktop.base.inputs'), t(props.run.input)],
                [
                  t('desktop.base.definition'),
                  <a class="text-link" href={href(`flows/${props.run.flowId}`)}>
                    {t(props.run.name)}
                    <Icon name="next" />
                  </a>,
                ],
              ]}
            />
          </section>
        </Show>
        <Show when={tab() === 'execution'}>
          <section>
            <ol class="timeline">
              <li>{t('desktop.base.stepRead')}</li>
              <li>{t(props.run.status === 'completed' ? 'desktop.base.stepWrite' : 'desktop.base.waiting')}</li>
            </ol>
          </section>
        </Show>
      </div>
    </section>
  );
}

export function RunResult(props: { run: ExampleRun }) {
  const { t } = usePreferences();
  return (
    <>
      <KeyValues
        items={[
          [t('desktop.base.status'), t(`desktop.base.${props.run.status}`)],
          [t('desktop.base.trigger'), t(`desktop.base.${props.run.origin}`)],
          [t('desktop.base.started'), t('desktop.base.runDate')],
          [t('desktop.base.modelUsed'), t('desktop.base.workspaceDefault')],
        ]}
      />
      <Show
        when={props.run.status === 'completed'}
        fallback={
          <a class="text-link" href={href('inbox')}>
            {t('desktop.base.request')}
            <Icon name="next" />
          </a>
        }
      >
        <section>
          <h3>{t('desktop.base.exampleOutput')}</h3>
          <p>{t(props.run.output)}</p>
        </section>
      </Show>
    </>
  );
}
