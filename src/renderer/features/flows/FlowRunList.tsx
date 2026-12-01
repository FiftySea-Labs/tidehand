import { createMemo, createSignal, For, Show } from 'solid-js';
import type { Data, Run } from '../../../shared/host';
import { activeRunStatuses } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Status, timestamp } from '../../ui/live';

type StatusFilter = 'all' | 'live' | 'succeeded' | 'attention';
type TriggerFilter = 'all' | 'flow_manual' | 'schedule' | 'object_call';

const COLLAPSED_LIMIT = 5;

function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return '';
  const end = endedAt ?? Date.now();
  const seconds = Math.max(1, Math.round((end - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function summarizeInput(input: Data | undefined): string {
  if (!input) return '';
  const entries = Object.entries(input)
    .filter(
      ([key, value]) =>
        value !== undefined && value !== null && value !== '' && !/token|password|secret|key|credential/i.test(key),
    )
    .slice(0, 2)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return entries.join(' · ').slice(0, 88);
}

/**
 * Filterable, compact run history list for a Flow workspace.
 * Surfaces trigger source, definition version, duration, and redacted input preview without nested cards.
 */
export function FlowRunList(props: {
  flowId: string;
  runs: Run[];
  selectedId?: string;
  onCancelQueued?: (runId: string) => void;
}) {
  const { t, tr, language } = usePreferences();
  const [statusFilter, setStatusFilter] = createSignal<StatusFilter>('all');
  const [triggerFilter, setTriggerFilter] = createSignal<TriggerFilter>('all');
  const [showAll, setShowAll] = createSignal(false);

  const hasMultipleTriggers = createMemo(() => {
    const triggers = new Set(
      props.runs.map((run) => (run.request.trigger === 'schedule_trial' ? 'schedule' : run.request.trigger)),
    );
    return triggers.size > 1;
  });

  const queuedRuns = createMemo(() => props.runs.filter((run) => run.status === 'queued'));

  const filtered = createMemo(() =>
    props.runs.filter((run) => {
      const sf = statusFilter();
      if (sf === 'live' && !activeRunStatuses.has(run.status)) return false;
      if (sf === 'succeeded' && run.status !== 'succeeded') return false;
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

  const visible = createMemo(() => (showAll() ? filtered() : filtered().slice(0, COLLAPSED_LIMIT)));

  function triggerLabel(trigger: Run['request']['trigger']): string {
    if (trigger === 'flow_manual') return t('manual');
    if (trigger === 'schedule') return t('scheduled');
    if (trigger === 'schedule_trial') return tr('Trial', '试跑');
    if (trigger === 'object_call') return tr('BOT call', '对象调用');
    return trigger;
  }

  return (
    <div class="flow-run-list-section">
      <Show when={queuedRuns().length > 0}>
        <div class="flow-queue-strip" role="status">
          <span class="muted">
            <Icon name="clock" /> {tr(`${queuedRuns().length} queued`, `${queuedRuns().length} 个排队中`)}
          </span>
          <div class="flow-queue-actions">
            <For each={queuedRuns().slice(0, 2)}>
              {(queued) => (
                <button type="button" class="text-link" onClick={() => props.onCancelQueued?.(queued.id)}>
                  {tr('Cancel queued', '取消排队')}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={props.runs.length > 0}>
        <div class="flow-run-filters">
          <ChoiceGroup<StatusFilter>
            label={tr('Filter runs by status', '按状态筛选运行')}
            value={statusFilter()}
            items={[
              { value: 'all', label: t('all') },
              { value: 'live', label: tr('In progress', '进行中') },
              { value: 'succeeded', label: tr('Succeeded', '成功') },
              { value: 'attention', label: tr('Attention', '需关注') },
            ]}
            onChange={(value) => {
              setStatusFilter(value);
              setShowAll(false);
            }}
          />
          <Show when={hasMultipleTriggers()}>
            <ChoiceGroup<TriggerFilter>
              label={tr('Filter runs by trigger', '按触发来源筛选')}
              value={triggerFilter()}
              items={[
                { value: 'all', label: tr('Any trigger', '全部来源') },
                { value: 'flow_manual', label: t('manual') },
                { value: 'schedule', label: t('scheduled') },
                { value: 'object_call', label: tr('BOT call', '调用') },
              ]}
              onChange={(value) => {
                setTriggerFilter(value);
                setShowAll(false);
              }}
            />
          </Show>
        </div>
      </Show>

      <Show
        when={visible().length > 0}
        fallback={
          <Empty
            icon="clock"
            label={props.runs.length ? tr('No matching runs', '没有符合筛选条件的运行') : t('noRuns')}
          />
        }
      >
        <div class="entry-list flow-run-entries">
          <For each={visible()}>
            {(item) => {
              const defVer = () =>
                typeof item.result?.definitionVersion === 'number' ? `v${item.result.definitionVersion}` : undefined;
              const duration = () => formatDuration(item.startedAt ?? item.createdAt, item.endedAt);
              const inputPreview = () => summarizeInput(item.request.input);
              return (
                <a
                  class="entry flow-run-row"
                  href={href(`flows/${props.flowId}/runs/${item.id}`)}
                  aria-current={props.selectedId === item.id ? 'true' : undefined}
                >
                  <Icon name={activeRunStatuses.has(item.status) ? 'sparkles' : 'clock'} />
                  <span class="entry-copy">
                    <span class="flow-run-row-head">
                      <strong>
                        <Status value={item.status} />
                      </strong>
                      <Show
                        when={item.result?.preRunSkipped === true}
                        fallback={
                          <Show when={item.result?.noUpdate === true}>
                            <span class="flow-meta-pill">{tr('No update', '无更新')}</span>
                          </Show>
                        }
                      >
                        <span class="flow-meta-pill">{tr('0-token skip', '零消耗跳过')}</span>
                      </Show>
                      <span class="flow-meta-pill">{triggerLabel(item.request.trigger)}</span>
                      <Show when={defVer()}>{(v) => <span class="flow-meta-pill">{v()}</span>}</Show>
                      <Show when={duration()}>{(d) => <span class="muted flow-run-duration">{d()}</span>}</Show>
                    </span>
                    <span class="flow-run-row-sub">
                      <span>{timestamp(item.createdAt, language())}</span>
                      <Show when={inputPreview()}>
                        {(summary) => <span class="flow-run-input-preview">· {summary()}</span>}
                      </Show>
                    </span>
                  </span>
                  <Icon name="next" />
                </a>
              );
            }}
          </For>
        </div>
        <Show when={filtered().length > COLLAPSED_LIMIT}>
          <button type="button" class="text-link flow-show-more" onClick={() => setShowAll((v) => !v)}>
            {showAll()
              ? tr('Show fewer runs', '收起运行列表')
              : tr(`Show all ${filtered().length} runs`, `展开全部 ${filtered().length} 条运行`)}
          </button>
        </Show>
      </Show>
    </div>
  );
}
