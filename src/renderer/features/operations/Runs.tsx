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
      <PageHead title={t('runs')} />
      <Show when={props.runs.length} fallback={<Empty icon="clock" label={t('noRuns')} />}>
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
        {t('runs')}
      </a>
      <PageHead
        title={t(props.run.name)}
        actions={
          <Action icon="play" disabled>
            {t('run')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('runDetails')}
        items={[
          { value: 'result', label: t('result') },
          { value: 'context', label: t('context') },
          { value: 'execution', label: t('execution') },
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
                [t('context'), t('isolatedContext')],
                [t('inputs'), t(props.run.input)],
                [
                  t('definition'),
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
              <li>{t('stepRead')}</li>
              <li>{t(props.run.status === 'completed' ? 'stepWrite' : 'waiting')}</li>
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
          [t('status'), t(props.run.status)],
          [t('trigger'), t(props.run.origin)],
          [t('started'), t('runDate')],
          [t('modelUsed'), t('workspaceDefault')],
        ]}
      />
      <Show
        when={props.run.status === 'completed'}
        fallback={
          <a class="text-link" href={href('inbox')}>
            {t('request')}
            <Icon name="next" />
          </a>
        }
      >
        <section>
          <h3>{t('exampleOutput')}</h3>
          <p>{t(props.run.output)}</p>
        </section>
      </Show>
    </>
  );
}
