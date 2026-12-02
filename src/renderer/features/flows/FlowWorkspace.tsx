import { createMemo, createSignal, For, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, KeyValues, Modal, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { RunEntry } from '../operations/RunEntry';
import { RunResult } from '../operations/Runs';
import { ScheduleLinks } from '../operations/ScheduleLinks';
import type { ExampleRun, ExampleSchedule } from '../operations/examples';
import type { ExampleFlow } from './examples';
import { FlowAvatar } from './FlowAvatar';
import { FlowForm } from './Flows';
import './flows.css';

export function FlowWorkspace(props: {
  flow: ExampleFlow;
  panel: WorkspacePanel;
  runs: readonly ExampleRun[];
  schedules: readonly ExampleSchedule[];
  runId?: string;
}) {
  const { t } = usePreferences();
  const [runForm, setRunForm] = createSignal(false);
  const history = createMemo(() => props.runs.filter((run) => run.flowId === props.flow.id));
  const latest = () => history().find((run) => run.id === props.flow.lastRun) ?? history()[0];
  const selected = () => history().find((run) => run.id === props.runId) ?? latest();

  return (
    <>
      <WorkspaceLayout
        panel={props.panel}
        name={t(props.flow.name)}
        inspectorLabel={t('desktop.base.flowDetails')}
        mark={<FlowAvatar flow={{ id: props.flow.id, name: t(props.flow.name) }} size="small" />}
        inspector={<FlowInspector flow={props.flow} schedules={props.schedules} />}
      >
        <div class="flow-runs">
          <div class="flow-runs-header">
            <h2>{t('desktop.base.runHistory')}</h2>
            <Action icon="play" primary onClick={() => setRunForm(true)}>
              {t('desktop.base.run')}
            </Action>
          </div>
          <Show when={history().length} fallback={<Empty icon="clock" label={t('desktop.base.noRuns')} />}>
            <div class="entry-list">
              <For each={history()}>{(run) => <RunEntry run={run} inFlow selected={selected()?.id === run.id} />}</For>
            </div>
          </Show>
          <Show when={selected()} keyed>
            {(run) => (
              <section class="flow-result">
                <div class="flow-runs-header">
                  <h2>{t('desktop.base.result')}</h2>
                  <a class="text-link" href={href(`runs/${run.id}`)}>
                    {t('desktop.base.runDetails')}
                    <Icon name="next" />
                  </a>
                </div>
                <RunResult run={run} />
              </section>
            )}
          </Show>
        </div>
      </WorkspaceLayout>
      <Show when={runForm()}>
        <Modal title={t('desktop.base.run')} onClose={() => setRunForm(false)}>
          <PreviewForm finish="desktop.base.run">
            <Field label={t(props.flow.input)} multiline />
            <KeyValues
              items={[
                [t('desktop.base.context'), t('desktop.base.isolatedContext')],
                [t('desktop.base.model'), t('desktop.base.workspaceDefault')],
                [t('desktop.base.permissions'), t('desktop.base.noFolders')],
              ]}
            />
          </PreviewForm>
        </Modal>
      </Show>
    </>
  );
}

function FlowInspector(props: { flow: ExampleFlow; schedules: readonly ExampleSchedule[] }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'definition' | 'schedules'>('definition');
  const [editing, setEditing] = createSignal(false);
  const schedules = () =>
    props.schedules.filter((schedule) => schedule.mode === 'flowMode' && schedule.executor === props.flow.name);

  return (
    <>
      <div class="inspector-identity">
        <FlowAvatar flow={{ id: props.flow.id, name: t(props.flow.name) }} size="large" />
        <h2>{t(props.flow.name)}</h2>
      </div>
      <ChoiceGroup
        label={t('desktop.base.flowDetails')}
        items={[
          { value: 'definition', label: t('desktop.base.definition') },
          { value: 'schedules', label: t('desktop.base.schedules') },
        ]}
        value={tab()}
        onChange={setTab}
      />
      <Show
        when={tab() === 'definition'}
        fallback={
          <div class="detail-section">
            <ScheduleLinks schedules={schedules()} />
          </div>
        }
      >
        <div class="flow-definition">
          <section>
            <h3>{t('desktop.base.goal')}</h3>
            <p>{t(props.flow.goal)}</p>
          </section>
          <section>
            <h3>{t('desktop.base.steps')}</h3>
            <ol>
              <For each={props.flow.steps}>{(step) => <li>{t(step)}</li>}</For>
            </ol>
          </section>
          <KeyValues
            items={[
              [t('desktop.base.inputs'), t(props.flow.input)],
              [t('desktop.base.output'), t(props.flow.output)],
              [t('desktop.base.model'), t('desktop.base.workspaceDefault')],
            ]}
          />
          <Action onClick={() => setEditing(true)}>{t('desktop.base.edit')}</Action>
        </div>
      </Show>
      <Show when={editing()}>
        <Modal title={t('desktop.base.definition')} onClose={() => setEditing(false)}>
          <FlowForm flow={props.flow} />
        </Modal>
      </Show>
    </>
  );
}
