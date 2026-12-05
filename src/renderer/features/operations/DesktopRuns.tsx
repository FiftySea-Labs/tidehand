import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import type { HostErrorDetails } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { activeRunStatuses, createHostQuery } from '../../app/host';
import { go, href } from '../../app/navigation';
import { useI18n } from '../../i18n/preferences';
import { EntityAvatar } from '../../shared/avatar/EntityAvatar';
import { RunDetailCanvas } from '../../shared/execution/run-detail/RunDetailCanvas';
import {
  formatCompactDuration,
  formatRunTriggerLabel,
  isAttentionRunStatus,
  isFailedRunStatus,
  summarizeRunListExcerpt,
} from '../../shared/execution/run-detail/run-detail-utils';
import { ChoiceGroup, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, Status, timestamp } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';

type RunFilterView = 'background' | 'live' | 'attention' | 'all';

const NOISE_TRIGGERS = new Set<Run['request']['trigger']>([
  'bot_message',
  'group_message',
  'memory_review',
  'memory_curation',
]);
const SPLIT_MIN_WIDTH = 900;

function statusDotClass(status: Run['status']): string {
  if (status === 'succeeded' || status === 'partial') return 'is-ok';
  if (isFailedRunStatus(status)) return 'is-failed';
  if (status === 'waiting_approval' || status === 'waiting_input') return 'is-waiting';
  if (activeRunStatuses.has(status)) return 'is-live';
  return '';
}

/**
 * Standalone Desktop Runs workspace (`#/runs` & `#/runs/:runId`).
 * Renders a Master-Detail split pane at standard desktop widths (>= 900px) and
 * stacks into single-column list/detail views on compact windows.
 */
export function DesktopRuns(props: { runId?: string; bots: Bot[]; flows: Flow[] }) {
  const { t, language, formatError } = useI18n();
  const [view, setView] = createSignal<RunFilterView>('background');
  const [query, setQuery] = createSignal('');
  const [containerWidth, setContainerWidth] = createSignal(1120);
  const [selectedId, setSelectedId] = createSignal<string | undefined>(props.runId);
  const [stageShellEl, setStageShellEl] = createSignal<HTMLDivElement>();
  const [stageScrollEl, setStageScrollEl] = createSignal<HTMLDivElement>();
  let rootRef: HTMLElement | undefined;

  const history = createHostQuery<Run[]>('runs.list', () => ({}), true);
  const groupChats = createHostQuery<Array<{ id: string; name: string }>>('groupChats.list', () => ({}), true);

  // Synchronize route param changes into selected run id.
  createEffect(
    () => props.runId,
    (id) => {
      if (id) setSelectedId(id);
    },
  );

  // Measure workspace width to switch cleanly between split and single-column layouts.
  function bindRoot(el: HTMLElement) {
    rootRef = el;
    setContainerWidth(el.clientWidth || window.innerWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (w > 0) setContainerWidth(Math.round(w));
    });
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  }

  const isNarrow = () => containerWidth() < SPLIT_MIN_WIDTH;

  const botsById = createMemo(() => new Map(props.bots.map((b) => [b.id, b])));
  const flowsById = createMemo(() => new Map(props.flows.map((f) => [f.id, f])));

  const targetNamesById = createMemo(() => {
    const map = new Map<string, string>();
    for (const bot of props.bots) map.set(bot.id, bot.name);
    for (const flow of props.flows) map.set(flow.id, flow.name);
    for (const group of groupChats.data() ?? []) map.set(group.id, group.name);
    return map;
  });

  const executorName = (run: Run) =>
    (run.request.executor.kind === 'bot'
      ? botsById().get(run.request.executor.id)?.name
      : flowsById().get(run.request.executor.id)?.name) ?? run.request.executor.id;

  const formatErrMessage = (error: unknown, detail?: Run['errorDetail']) =>
    formatError(error, detail as HostErrorDetails | undefined).message;

  // Ensure a deep-linked run (e.g. a chat message run) is visible in the rail once per route target
  // without overriding subsequent manual filter changes on background list refreshes.
  let anchoredRunId: string | undefined;
  createEffect(
    () => ({ runId: props.runId, list: history.data() }),
    ({ runId, list }) => {
      if (!runId) {
        anchoredRunId = undefined;
        return;
      }
      if (!list || anchoredRunId === runId) return;
      const target = list.find((r) => r.id === runId);
      if (!target) return;
      anchoredRunId = runId;
      if (view() === 'background' && NOISE_TRIGGERS.has(target.request.trigger)) {
        setView('all');
      }
    },
  );

  const visible = createMemo(() => {
    const q = query().trim().toLowerCase();
    return (history.data() ?? []).filter((run) => {
      const v = view();
      if (v === 'live' && !activeRunStatuses.has(run.status)) return false;
      if (v === 'background' && NOISE_TRIGGERS.has(run.request.trigger)) return false;
      if (v === 'attention' && !isAttentionRunStatus(run.status)) return false;
      if (!q) return true;
      const name = executorName(run).toLowerCase();
      const trigger = formatRunTriggerLabel(run.request.trigger, t).toLowerCase();
      const excerpt = (run.text ?? '').slice(0, 240).toLowerCase();
      const err = (run.error ?? '').toLowerCase();
      return (
        name.includes(q) ||
        trigger.includes(q) ||
        excerpt.includes(q) ||
        err.includes(q) ||
        run.id.toLowerCase().includes(q)
      );
    });
  });

  // In split mode, auto-select the newest visible run when none is explicitly selected.
  const activeRunId = createMemo(() => {
    if (props.runId) return props.runId;
    if (isNarrow()) return undefined;
    const list = visible();
    const current = selectedId();
    if (current && list.some((r) => r.id === current)) return current;
    return list[0]?.id;
  });

  // Fetch full authoritative Run payload via `runs.get` (includes full steps, reasoning, uiBlocks, result).
  const fullRun = createHostQuery<Run>('runs.get', () => (activeRunId() ? { runId: activeRunId() } : undefined), true);

  const resolvedRun = createMemo(() => {
    const id = activeRunId();
    if (!id) return undefined;
    const fetched = fullRun.data();
    if (fetched && fetched.id === id) return fetched;
    return (history.data() ?? []).find((r) => r.id === id);
  });

  function selectRun(id: string) {
    setSelectedId(id);
    if (props.runId || isNarrow()) {
      go(`runs/${id}`);
    }
  }

  // Keyboard ArrowUp / ArrowDown navigation across the left rail when not typing in an input.
  function handleKeyDown(event: KeyboardEvent) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest('input, textarea, select, [contenteditable="true"]')) return;
    const list = visible();
    if (list.length === 0) return;
    const currentId = activeRunId();
    const idx = list.findIndex((r) => r.id === currentId);
    const nextIdx =
      event.key === 'ArrowDown' ? (idx < 0 ? 0 : Math.min(list.length - 1, idx + 1)) : idx <= 0 ? 0 : idx - 1;
    const next = list[nextIdx];
    if (next && next.id !== currentId) {
      event.preventDefault();
      selectRun(next.id);
      queueMicrotask(() => {
        const el = rootRef?.querySelector(`[data-run-row-id="${CSS.escape(next.id)}"]`);
        el?.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  const showRail = () => !isNarrow() || !props.runId;
  const showStage = () => !isNarrow() || Boolean(props.runId);

  return (
    <section ref={bindRoot} class={['runs-workspace', { 'is-narrow': isNarrow() }]} onKeyDown={handleKeyDown}>
      <Show when={showRail()}>
        <aside class="runs-rail" aria-label={t('desktop.base.runs')}>
          <div class="runs-rail-header">
            <h1>{t('desktop.base.runs')}</h1>
            <Show when={visible().length > 0}>
              <span class="runs-rail-count">{t('desktop.operations.runsCount', { count: visible().length })}</span>
            </Show>
          </div>

          <div class="runs-rail-filters">
            <ChoiceGroup<RunFilterView>
              label={t('desktop.base.runs')}
              items={[
                { value: 'background', label: t('desktop.operations.automationShort') },
                { value: 'live', label: t('desktop.flows.inProgress') },
                { value: 'attention', label: t('desktop.operations.attentionFilter') },
                { value: 'all', label: t('desktop.base.all') },
              ]}
              value={view()}
              onChange={setView}
            />
            <div class="runs-rail-search-wrap">
              <Icon name="search" />
              <input
                type="search"
                class="runs-rail-search"
                value={query()}
                placeholder={t('desktop.operations.searchRuns')}
                aria-label={t('desktop.operations.searchRuns')}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
            </div>
          </div>

          <Loading active={history.loading()} />
          <ErrorNotice error={history.error()} onRetry={history.refresh} />

          <Show
            when={visible().length > 0}
            fallback={
              <Show when={!history.loading()}>
                <Empty
                  compact
                  icon="clock"
                  label={history.data()?.length ? t('desktop.flows.noMatchingRuns') : t('desktop.base.noRuns')}
                />
              </Show>
            }
          >
            <div class="runs-rail-scroll">
              <For each={visible()} keyed={(run) => run.id}>
                {(run) => {
                  const isFlow = () => run().request.executor.kind === 'flow';
                  const name = () => executorName(run());
                  const dur = () =>
                    formatCompactDuration(run().startedAt ?? run().createdAt, run().endedAt, run().timing?.durationMs);
                  const excerpt = () => summarizeRunListExcerpt(run(), t, formatErrMessage);
                  const botRecord = () => (!isFlow() ? botsById().get(run().request.executor.id) : undefined);
                  const flowRecord = () => (isFlow() ? flowsById().get(run().request.executor.id) : undefined);
                  const selected = () => activeRunId() === run().id;

                  return (
                    <a
                      data-run-row-id={run().id}
                      class="runs-rail-row"
                      href={href(`runs/${run().id}`)}
                      aria-current={selected() ? 'true' : undefined}
                      onClick={(e) => {
                        if (!isNarrow() && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
                          e.preventDefault();
                          selectRun(run().id);
                        }
                      }}
                    >
                      <span class="runs-rail-row-top">
                        <span class="runs-rail-row-identity">
                          <EntityAvatar
                            entity={isFlow() ? 'flow' : 'bot'}
                            config={
                              isFlow()
                                ? resolveFlowAvatar(flowRecord() ?? { id: run().request.executor.id })
                                : resolveBotAvatar(botRecord() ?? { id: run().request.executor.id })
                            }
                            name={name()}
                            size="xs"
                          />
                          <span class="runs-rail-row-name">{name()}</span>
                        </span>
                        <Show when={dur()}>{(d) => <span class="runs-rail-row-dur">{d()}</span>}</Show>
                      </span>
                      <span class="runs-rail-row-meta">
                        <span class={`run-status-dot ${statusDotClass(run().status)}`} />
                        <Status value={run().status} />
                        <span>· {formatRunTriggerLabel(run().request.trigger, t)}</span>
                        <span>· {timestamp(run().createdAt, language())}</span>
                      </span>
                      <Show when={excerpt()}>
                        {(ex) => (
                          <span class={['runs-rail-row-excerpt', { 'is-error': ex().tone === 'error' }]}>
                            {ex().text}
                          </span>
                        )}
                      </Show>
                    </a>
                  );
                }}
              </For>
            </div>
          </Show>
        </aside>
      </Show>

      <Show when={showStage()}>
        <div ref={setStageShellEl} class="runs-stage-shell">
          <div ref={setStageScrollEl} class="runs-stage">
            <div class="runs-stage-inner">
              <Show when={isNarrow() && props.runId}>
                <a class="breadcrumb" href={href('runs')}>
                  <Icon name="back" />
                  {t('desktop.base.runs')}
                </a>
              </Show>

              <Loading active={Boolean(activeRunId()) && fullRun.loading() && !resolvedRun()} />
              <ErrorNotice error={fullRun.error()} onRetry={fullRun.refresh} />

              <Show
                when={resolvedRun()}
                fallback={
                  <Show when={!history.loading() && !fullRun.loading()}>
                    <Empty icon="clock" label={t('desktop.operations.selectRunToInspect')} />
                  </Show>
                }
              >
                {(run) => {
                  const isFlow = () => run().request.executor.kind === 'flow';
                  return (
                    <RunDetailCanvas
                      run={run()}
                      mode="standalone"
                      executorName={executorName(run())}
                      bot={!isFlow() ? botsById().get(run().request.executor.id) : undefined}
                      flow={isFlow() ? flowsById().get(run().request.executor.id) : undefined}
                      targetNamesById={targetNamesById()}
                      onSelectRun={(id) => selectRun(id)}
                      scrollStage={stageShellEl()}
                      scrollContainer={stageScrollEl()}
                    />
                  );
                }}
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}
