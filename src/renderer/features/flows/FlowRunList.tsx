import { formatCompactDuration } from '@tidehand/i18n';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { Data, Run } from '../../../shared/host';
import { activeRunStatuses } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { Status, timestamp } from '../../ui/live';

type StatusFilter = 'all' | 'live' | 'attention';
type TriggerFilter = 'all' | 'flow_manual' | 'schedule' | 'object_call';

const formatDuration = (startedAt?: number, endedAt?: number): string => formatCompactDuration(startedAt, endedAt);

function summarizeInput(input: Data | undefined): string {
  if (!input) return '';
  const entries = Object.entries(input)
    .filter(
      ([key, value]) =>
        value !== undefined && value !== null && value !== '' && !/token|password|secret|key|credential/i.test(key),
    )
    .slice(0, 2)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return entries.join(' · ').slice(0, 64);
}

/**
 * Left-rail run history list for the Desktop Flow Runs split pane.
 * Uses transparent active row + 6px coral dot and quiet 2-line hierarchy (no pill overload).
 */
export function FlowRunList(props: {
  flowId: string;
  runs: Run[];
  selectedId?: string;
  onSelect?: (runId: string) => void;
  onResumeQueued?: (runId: string) => void;
  onCancelQueued?: (runId: string) => void;
}) {
  const { t, language } = usePreferences();
  const [statusFilter, setStatusFilter] = createSignal<StatusFilter>('all');
  const [triggerFilter, setTriggerFilter] = createSignal<TriggerFilter>('all');

  const hasMultipleTriggers = createMemo(() => {
    const triggers = new Set(
      props.runs.map((run) => (run.request.trigger === 'schedule_trial' ? 'schedule' : run.request.trigger)),
    );
    return triggers.size > 1;
  });

  const queuedRuns = createMemo(() =>
    props.runs
      .filter((run) => run.status === 'queued')
      .sort((a, b) => Number(b.restorePaused === true) - Number(a.restorePaused === true)),
  );

  const filtered = createMemo(() =>
    props.runs.filter((run) => {
      const sf = statusFilter();
      if (sf === 'live' && !activeRunStatuses.has(run.status)) return false;
      if (
        sf === 'attention' &&
        !['failed', 'partial', 'interrupted', 'cancelled', 'waiting_approval', 'waiting_input'].includes(run.status)
      ) {
        return false;
      }
      const tf = triggerFilter();
      if (tf === 'flow_manual' && run.request.trigger !== 'flow_manual') return false;
      if (tf === 'schedule' && run.request.trigger !== 'schedule' && run.request.trigger !== 'schedule_trial')
        return false;
      if (tf === 'object_call' && run.request.trigger !== 'object_call') return false;
      return true;
    }),
  );

  function triggerLabel(trigger: Run['request']['trigger']): string {
    if (trigger === 'flow_manual') return t('desktop.base.manual');
    if (trigger === 'schedule') return t('desktop.base.scheduled');
    if (trigger === 'schedule_trial') return t('desktop.flows.trial');
    if (trigger === 'object_call') return t('desktop.flows.botCall2');
    return trigger;
  }

  return (
    <div class="flow-run-rail-inner">
      <Show when={queuedRuns().length > 0}>
        <div class="flow-queue-strip" role="status">
          <span class="muted">
            <Icon name="clock" /> {t('desktop.flows.queued', { count: queuedRuns().length })}
          </span>
          <div class="flow-queue-actions">
            <For each={queuedRuns().slice(0, 2)}>
              {(queued) => (
                <>
                  <Show when={queued.restorePaused === true && props.onResumeQueued}>
                    <button
                      type="button"
                      class="text-link"
                      title={t('desktop.bots.pausedAfterRestart')}
                      onClick={() => props.onResumeQueued?.(queued.id)}
                    >
                      {t('desktop.flows.resume')}
                    </button>
                  </Show>
                  <button type="button" class="text-link" onClick={() => props.onCancelQueued?.(queued.id)}>
                    {t('desktop.flows.cancelQueued')}
                  </button>
                </>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={props.runs.length > 0}>
        <div class="flow-run-filters">
          <ChoiceGroup<StatusFilter>
            label={t('desktop.flows.filterRunsByStatus')}
            value={statusFilter()}
            items={[
              { value: 'all', label: t('desktop.base.all') },
              { value: 'live', label: t('desktop.flows.inProgress') },
              { value: 'attention', label: t('desktop.flows.attention') },
            ]}
            onChange={setStatusFilter}
          />
          <Show when={hasMultipleTriggers()}>
            <SelectMenu
              variant="compact"
              align="end"
              ariaLabel={t('desktop.flows.filterRunsByTrigger')}
              value={triggerFilter()}
              options={[
                { value: 'all', label: t('desktop.flows.anyTrigger') },
                { value: 'flow_manual', label: t('desktop.base.manual') },
                { value: 'schedule', label: t('desktop.base.scheduled') },
                { value: 'object_call', label: t('desktop.flows.botCall3') },
              ]}
              onChange={(value) => setTriggerFilter(value as TriggerFilter)}
            />
          </Show>
        </div>
      </Show>

      <Show
        when={filtered().length > 0}
        fallback={
          <Empty
            icon="clock"
            label={props.runs.length ? t('desktop.flows.noMatchingRuns') : t('desktop.base.noRuns')}
          />
        }
      >
        <div class="flow-run-list-scroll">
          <For each={filtered()} keyed={(item) => item.id}>
            {(item) => {
              const defVer = () =>
                typeof item().result?.definitionVersion === 'number'
                  ? `v${item().result!.definitionVersion}`
                  : undefined;
              const duration = () => formatDuration(item().startedAt ?? item().createdAt, item().endedAt);
              const inputPreview = () => summarizeInput(item().request.input);
              const quietTag = () =>
                item().status === 'queued' && item().restorePaused === true
                  ? t('desktop.bots.pausedAfterRestartShort')
                  : item().result?.preRunSkipped === true
                    ? t('desktop.flows.0TokenSkip')
                    : item().result?.noUpdate === true
                      ? t('desktop.flows.noUpdate')
                      : undefined;
              return (
                <a
                  class="flow-run-row"
                  href={href(`flows/${props.flowId}/runs/${item().id}`)}
                  aria-current={props.selectedId === item().id ? 'true' : undefined}
                  onClick={(e) => {
                    if (props.onSelect) {
                      e.preventDefault();
                      props.onSelect(item().id);
                    }
                  }}
                >
                  <span class="flow-run-row-head">
                    <span class="flow-run-row-primary">
                      <strong>
                        <Status value={item().status} />
                      </strong>
                      <span class="muted">· {triggerLabel(item().request.trigger)}</span>
                    </span>
                    <Show when={duration()}>{(d) => <span class="muted flow-run-duration">{d()}</span>}</Show>
                  </span>
                  <span class="flow-run-row-sub">
                    <span>{timestamp(item().createdAt, language())}</span>
                    <Show when={defVer()}>{(v) => <span>· {v()}</span>}</Show>
                    <Show when={quietTag()}>{(tag) => <span>· {tag()}</span>}</Show>
                    <Show when={inputPreview()}>
                      {(summary) => <span class="flow-run-input-preview">· {summary()}</span>}
                    </Show>
                  </span>
                </a>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
