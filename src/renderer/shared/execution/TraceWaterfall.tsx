import { createMemo, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

interface TraceSpan {
  id: string;
  label: string;
  kind: 'queue' | 'ttft' | 'generation' | 'tool' | 'child_run' | 'memory';
  status: 'ok' | 'running' | 'failed' | 'muted';
  offsetPct: number;
  widthPct: number;
  durationMs: number;
  summary?: string;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function formatCount(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  return n.toLocaleString();
}

/**
 * Calm, on-demand execution trace waterfall showing proportional timing lanes
 * (queue, first-token/reasoning, tool & child-BOT steps, generation) alongside
 * token and throughput metrics.
 */
export function TraceWaterfall(props: {
  run: Run;
  defaultOpen?: boolean;
  embedded?: boolean;
  onSelectStep?: (stepId: string) => void;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(props.defaultOpen === true || props.embedded === true);

  const totalTokens = createMemo(() => {
    const u = props.run.usage;
    if (!u) return undefined;
    if (typeof u.totalTokens === 'number') return u.totalTokens;
    const sum = (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.reasoningTokens ?? 0);
    return sum > 0 ? sum : undefined;
  });

  const timelineBounds = createMemo(() => {
    const start = props.run.startedAt ?? props.run.createdAt;
    const end =
      props.run.endedAt ??
      Math.max(
        start + (props.run.timing?.durationMs ?? 0),
        ...(props.run.steps ?? []).map((s) => s.endedAt ?? s.startedAt),
        start + 1,
      );
    const spanMs = Math.max(1, end - start, props.run.timing?.durationMs ?? 0);
    return { start, end, spanMs };
  });

  const spans = createMemo<TraceSpan[]>(() => {
    const { start, end, spanMs } = timelineBounds();
    const list: TraceSpan[] = [];
    const timing = props.run.timing;

    if (timing?.queuedMs && timing.queuedMs >= 50) {
      list.push({
        id: 'phase-queue',
        label: t('desktop.execution.queueWait'),
        kind: 'queue',
        status: 'muted',
        offsetPct: 0,
        widthPct: Math.max(3, Math.min(25, (timing.queuedMs / (spanMs + timing.queuedMs)) * 100)),
        durationMs: timing.queuedMs,
      });
    }

    if (timing?.ttftMs !== undefined && timing.ttftMs > 0) {
      list.push({
        id: 'phase-ttft',
        label: props.run.reasoning?.trim()
          ? t('desktop.execution.thinkingTtft')
          : t('desktop.execution.firstTokenTtft'),
        kind: 'ttft',
        status: 'ok',
        offsetPct: 0,
        widthPct: Math.max(4, Math.min(100, (timing.ttftMs / spanMs) * 100)),
        durationMs: timing.ttftMs,
      });
    }

    for (const step of props.run.steps ?? []) {
      const sStart = Math.max(start, step.startedAt);
      const sEnd = Math.max(sStart, step.endedAt ?? end);
      const dur = Math.max(0, sEnd - sStart);
      const offsetPct = Math.max(0, Math.min(96, ((sStart - start) / spanMs) * 100));
      const widthPct = Math.max(3, Math.min(100 - offsetPct, (dur / spanMs) * 100));
      list.push({
        id: step.id,
        label: step.label || step.name,
        kind: step.kind,
        status: step.status === 'failed' ? 'failed' : step.status === 'running' ? 'running' : 'ok',
        offsetPct,
        widthPct,
        durationMs: dur,
        summary: step.error ?? step.summary,
      });
    }

    if (timing?.generationMs !== undefined && timing.generationMs > 0) {
      const genStart = timing.ttftMs ?? 0;
      const offsetPct = Math.max(0, Math.min(96, (genStart / spanMs) * 100));
      const widthPct = Math.max(4, Math.min(100 - offsetPct, (timing.generationMs / spanMs) * 100));
      list.push({
        id: 'phase-gen',
        label: t('desktop.execution.outputStream'),
        kind: 'generation',
        status: props.run.status === 'failed' ? 'failed' : 'ok',
        offsetPct,
        widthPct,
        durationMs: timing.generationMs,
        summary: timing.tokensPerSec ? `${timing.tokensPerSec} tok/s` : undefined,
      });
    }

    return list;
  });

  const hasData = () => spans().length > 0 || totalTokens() !== undefined || props.run.timing?.durationMs !== undefined;

  const summaryLabel = () => {
    const parts: string[] = [t('desktop.execution.timeline')];
    const dur =
      props.run.timing?.durationMs ??
      (props.run.startedAt && props.run.endedAt ? props.run.endedAt - props.run.startedAt : undefined);
    if (dur !== undefined) parts.push(formatMs(dur));
    const tok = totalTokens();
    if (tok !== undefined) parts.push(`${formatCount(tok)} tok`);
    return parts.join(' · ');
  };

  return (
    <Show when={hasData()}>
      <section
        class={['trace-waterfall', { 'is-embedded': props.embedded }]}
        aria-label={t('desktop.execution.executionTraceWaterfall')}
      >
        <Show when={!props.embedded}>
          <button
            type="button"
            class="trace-waterfall-toggle"
            aria-expanded={open() ? 'true' : 'false'}
            onClick={() => setOpen((v) => !v)}
          >
            <Icon name="clock" />
            <span>{summaryLabel()}</span>
            <Icon name={open() ? 'up' : 'down'} />
          </button>
        </Show>

        <Show when={props.embedded || open()}>
          <div class="trace-waterfall-panel">
            <Show when={spans().length > 0}>
              <div class="trace-lane-list">
                <For each={spans()}>
                  {(span) => {
                    const clickable = () =>
                      Boolean(
                        props.onSelectStep &&
                          (span.kind === 'tool' || span.kind === 'child_run' || span.kind === 'memory'),
                      );
                    return (
                      <div
                        class={['trace-lane', { 'is-clickable': clickable() }]}
                        role={clickable() ? 'button' : undefined}
                        tabindex={clickable() ? 0 : undefined}
                        onClick={() => {
                          if (clickable()) props.onSelectStep?.(span.id);
                        }}
                        onKeyDown={(e) => {
                          if (clickable() && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            props.onSelectStep?.(span.id);
                          }
                        }}
                      >
                        <div
                          class="trace-lane-label"
                          title={span.summary ? `${span.label} — ${span.summary}` : span.label}
                        >
                          <span class={`trace-dot is-${span.status}`} />
                          <span class="trace-lane-name">{span.label}</span>
                        </div>
                        <div class="trace-lane-track">
                          <div
                            class={`trace-bar is-${span.kind} is-${span.status}`}
                            style={{ left: `${span.offsetPct}%`, width: `${span.widthPct}%` }}
                            title={`${span.label}: ${formatMs(span.durationMs)}`}
                          />
                        </div>
                        <span class="trace-lane-dur">{formatMs(span.durationMs)}</span>
                      </div>
                    );
                  }}
                </For>
              </div>
              <Show when={props.onSelectStep && (props.run.steps?.length ?? 0) > 0}>
                <p class="trace-waterfall-hint muted">{t('desktop.operations.waterfallHint')}</p>
              </Show>
            </Show>

            <Show when={props.run.usage || props.run.timing?.tokensPerSec}>
              <div class="trace-metrics-strip">
                <Show when={props.run.usage?.inputTokens !== undefined}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.settingsModels.input')}</span>
                    <strong>{formatCount(props.run.usage?.inputTokens)}</strong>
                  </span>
                </Show>
                <Show when={(props.run.usage?.cacheReadTokens ?? props.run.usage?.cachedTokens) !== undefined}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.execution.cached')}</span>
                    <strong>{formatCount(props.run.usage?.cacheReadTokens ?? props.run.usage?.cachedTokens)}</strong>
                  </span>
                </Show>
                <Show when={props.run.usage?.outputTokens !== undefined}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.settingsModels.output')}</span>
                    <strong>{formatCount(props.run.usage?.outputTokens)}</strong>
                  </span>
                </Show>
                <Show when={props.run.usage?.reasoningTokens !== undefined && props.run.usage.reasoningTokens > 0}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.usage.reasoning')}</span>
                    <strong>{formatCount(props.run.usage?.reasoningTokens)}</strong>
                  </span>
                </Show>
                <Show when={totalTokens() !== undefined}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.execution.total')}</span>
                    <strong>{formatCount(totalTokens())}</strong>
                  </span>
                </Show>
                <Show when={props.run.timing?.tokensPerSec !== undefined}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.execution.speed')}</span>
                    <strong>{props.run.timing?.tokensPerSec} tok/s</strong>
                  </span>
                </Show>
                <Show when={typeof props.run.usage?.reportedCostUsd === 'number'}>
                  <span class="trace-metric">
                    <span class="muted">{t('desktop.usage.cost')}</span>
                    <strong>${props.run.usage!.reportedCostUsd!.toFixed(4)}</strong>
                  </span>
                </Show>
              </div>
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}
