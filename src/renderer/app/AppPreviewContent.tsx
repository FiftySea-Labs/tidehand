import { Match, Show, Switch } from 'solid-js';
import { BotCatalog } from '../features/bots/BotCatalog';
import { BotWorkspace } from '../features/bots/BotWorkspace';
import type { exampleBots } from '../features/bots/examples';
import type { exampleFlows } from '../features/flows/examples';
import { FlowWorkspace } from '../features/flows/FlowWorkspace';
import { FlowCatalog } from '../features/flows/Flows';
import { Attention } from '../features/operations/Attention';
import type { exampleRuns, exampleSchedules } from '../features/operations/examples';
import { RunDetail, RunList } from '../features/operations/Runs';
import { ScheduleDetail, ScheduleList } from '../features/operations/Schedules';
import { Settings } from '../features/settings/Settings';
import { usePreferences } from '../i18n/preferences';
import { Action, Empty } from '../ui/components';
import { href } from './navigation';
import type { WorkspacePanel } from './workspace/WorkspaceLayout';

type PreviewBot = (typeof exampleBots)[number];
type PreviewFlow = (typeof exampleFlows)[number];
type PreviewSchedule = (typeof exampleSchedules)[number];
type PreviewRun = (typeof exampleRuns)[number];

export interface AppPreviewContentProps {
  page: string;
  parts: string[];
  recognized: boolean;
  examples: boolean;
  setting: Parameters<typeof Settings>[0]['page'];
  bots: readonly PreviewBot[];
  flows: readonly PreviewFlow[];
  schedules: readonly PreviewSchedule[];
  runs: readonly PreviewRun[];
  bot: PreviewBot | undefined;
  flow: PreviewFlow | undefined;
  schedule: PreviewSchedule | undefined;
  run: PreviewRun | undefined;
  panel: WorkspacePanel;
  onNewBot: () => void;
  onNewFlow: () => void;
  onNewSchedule: () => void;
  onConnectRemoteHost: () => void;
}

export function AppPreviewContent(props: AppPreviewContentProps) {
  const { t } = usePreferences();

  return (
    <Switch
      fallback={
        <main id="main-content" class="page-scroll" tabindex={-1}>
          <Switch>
            <Match when={props.page === 'bots'}>
              <BotCatalog bots={props.bots} onNew={props.onNewBot} />
            </Match>
            <Match when={props.page === 'flows'}>
              <FlowCatalog flows={props.flows} onNew={props.onNewFlow} />
            </Match>
            <Match when={props.page === 'schedules'}>
              <Show
                when={props.schedule}
                keyed
                fallback={<ScheduleList schedules={props.schedules} onNew={props.onNewSchedule} />}
              >
                {(item) => <ScheduleDetail schedule={item} />}
              </Show>
            </Match>
            <Match when={props.page === 'runs'}>
              <Show when={props.run} keyed fallback={<RunList runs={props.runs} />}>
                {(item) => <RunDetail run={item} />}
              </Show>
            </Match>
            <Match when={props.page === 'inbox'}>
              <Attention examples={props.examples} />
            </Match>
            <Match when={props.page === 'settings'}>
              <Settings page={props.setting} subTab={props.parts[2]} />
            </Match>
            <Match when={props.page === 'home' || !props.recognized}>
              <section class="empty-home">
                <Empty icon="chat" label={t('desktop.base.noBots')}>
                  <div class="actions">
                    <Action icon="plus" primary onClick={props.onNewBot}>
                      {t('desktop.base.newBot')}
                    </Action>
                    <Action onClick={props.onNewFlow}>{t('desktop.base.newFlow')}</Action>
                    <Action icon="monitor" onClick={props.onConnectRemoteHost}>
                      {t('desktop.nav.connectToAnExistingTidehand')}
                    </Action>
                  </div>
                </Empty>
                <Show when={!props.recognized}>
                  <a class="text-link" href={href('')}>
                    {t('desktop.base.home')}
                  </a>
                </Show>
              </section>
            </Match>
          </Switch>
        </main>
      }
    >
      <Match when={props.bot} keyed>
        {(item) => <BotWorkspace bot={item} panel={props.panel} schedules={props.schedules} />}
      </Match>
      <Match when={props.flow} keyed>
        {(item) => (
          <FlowWorkspace
            flow={item}
            panel={props.panel}
            runs={props.runs}
            schedules={props.schedules}
            runId={props.parts[2] === 'runs' ? props.parts[3] : undefined}
          />
        )}
      </Match>
    </Switch>
  );
}
