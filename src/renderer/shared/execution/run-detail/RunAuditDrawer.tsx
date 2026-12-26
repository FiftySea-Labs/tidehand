import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { LogRecord } from '../../../../shared/diagnostics';
import type { Run, RunEvent } from '../../../../shared/host';
import { invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading, Status, timestamp } from '../../../ui/live';
import { strategyLabel } from '../../../features/settings/route-labels';
import { formatCompactTokens, formatDurationMs, formatUsd } from '../../../features/usage/usage-format';
import { formatModelCompact, redactJsonForDisplay } from './run-detail-utils';

/**
 * Collapsible Technical & Audit drawer placed quietly at the bottom of RunDetailCanvas.
 * Consolidates model routing, token & latency telemetry, redacted input snapshots,
 * bounded correlated runtime logs with error filtering, diagnostic bundle export,
 * and low-level status events without cluttering the primary reading surface.
 */
export function RunAuditDrawer(props: {
  run: Run;
  open: boolean;
  onToggle: (open: boolean) => void;
  logs: LogRecord[];
  logFilter: 'all' | 'errors';
  onLogFilterChange: (filter: 'all' | 'errors') => void;
  canExportDiagnostics?: boolean;
  onExportDiagnostics: () => void;
}) {
  const { t, language } = usePreferences();
  const [inputsOpen, setInputsOpen] = createSignal(false);
  const [eventsOpen, setEventsOpen] = createSignal(false);
  const [copiedInput, setCopiedInput] = createSignal(false);
  const [events, setEvents] = createSignal<RunEvent[]>([]);
  const [eventLoading, setEventLoading] = createSignal(false);
  const [eventError, setEventError] = createSignal<unknown>();
  const [retryCount, setRetryCount] = createSignal(0);

  let currentRunId: string | undefined;
  let cursor = 0;
  let generation = 0;

  onCleanup(() => {
    ++generation;
  });

  // Load low-level status events lazily only when the developer opens the raw events disclosure.
  createEffect(
    () => ({
      runId: props.run.id,
      lastSeq: props.run.lastSeq,
      active: props.open && eventsOpen(),
      retry: retryCount(),
    }),
    ({ runId, lastSeq, active }) => {
      if (currentRunId !== runId) {
        currentRunId = runId;
        cursor = 0;
        setEvents([]);
        setEventError(undefined);
        setInputsOpen(false);
        setEventsOpen(false);
        setCopiedInput(false);
        return;
      }
      if (!active || lastSeq <= cursor) return;
      const requested = ++generation;
      setEventLoading(cursor === 0);
      setEventError(undefined);
      void (async () => {
        try {
          while (requested === generation && cursor < lastSeq) {
            const entries = await invoke<RunEvent[]>('runs.events', { runId, afterSeq: cursor });
            if (requested !== generation) return;
            const fresh = entries.filter((entry) => entry.runId === runId && entry.seq > cursor);
            if (!fresh.length) break;
            cursor = Math.max(...fresh.map((entry) => entry.seq));
            const readable = fresh.filter(
              (item) => !['delta', 'text_delta', 'text.delta', 'reasoning_delta'].includes(item.type),
            );
            setEvents((prev) => [...prev, ...readable]);
          }
        } catch (err) {
          if (requested === generation) setEventError(err);
        } finally {
          if (requested === generation) setEventLoading(false);
        }
      })();
    },
  );

  const modelText = () => formatModelCompact(props.run.actualModel) || '—';

  const routingText = () => {
    const m = props.run.actualModel;
    const reason = m?.routingReason;
    const route = m?.routeName;
    const effective = m?.effectiveRoute;
    const fallback = m?.decision === 'fallback' ? t('desktop.operations.sourceSwitched') : undefined;
    if (typeof route !== 'string' || typeof reason !== 'string') return '';
    return [route, effective !== route ? effective : undefined, strategyLabel(reason, t), fallback]
      .filter(Boolean)
      .join(' · ');
  };

  const usageText = () => {
    const u = props.run.usage;
    if (!u) return '';
    const total =
      u.totalTokens ??
      (u.inputTokens ?? 0) +
        (u.outputTokens ?? 0) +
        (u.cacheReadTokens ?? u.cachedTokens ?? 0) +
        (u.cacheWriteTokens ?? 0) +
        (u.reasoningTokens ?? 0);
    if (total <= 0) return '';
    const detail: string[] = [];
    if (u.inputTokens !== undefined) detail.push(`${t('desktop.operations.in')} ${formatCompactTokens(u.inputTokens)}`);
    if (u.outputTokens !== undefined)
      detail.push(`${t('desktop.operations.out')} ${formatCompactTokens(u.outputTokens)}`);
    const cacheRead = u.cacheReadTokens ?? u.cachedTokens;
    if (cacheRead && cacheRead > 0) detail.push(`${t('desktop.operations.cache')} ${formatCompactTokens(cacheRead)}`);
    if (u.reasoningTokens && u.reasoningTokens > 0)
      detail.push(`${t('desktop.operations.think')} ${formatCompactTokens(u.reasoningTokens)}`);
    const parts = [formatCompactTokens(total)];
    if (detail.length) parts.push(`(${detail.join(' · ')})`);
    if (typeof u.reportedCostUsd === 'number' && u.reportedCostUsd > 0) parts.push(formatUsd(u.reportedCostUsd));
    return parts.join(' ');
  };

  const timingText = () => {
    const tm = props.run.timing;
    const dur =
      tm?.durationMs ??
      (props.run.endedAt ? Math.max(0, props.run.endedAt - (props.run.startedAt ?? props.run.createdAt)) : undefined);
    const parts: string[] = [];
    if (tm?.ttftMs !== undefined) parts.push(`TTFT ${formatDurationMs(tm.ttftMs)}`);
    if (dur !== undefined) parts.push(formatDurationMs(dur));
    if (tm?.tokensPerSec !== undefined) parts.push(`${tm.tokensPerSec} tok/s`);
    return parts.join(' · ');
  };

  const pacingItems = () => {
    const nudges = props.run.wrapUpNudges;
    if (!Array.isArray(nudges) || nudges.length === 0) return [];
    return nudges.map((n) =>
      t('desktop.operations.pacingAdvisoryEntry', {
        tier: n.tier === 'final' ? t('desktop.operations.pacingTierFinal') : t('desktop.operations.pacingTierSoft'),
        effectiveWaves: n.effectiveWaves,
        rawWaves: n.rawWaves,
        effectiveCalls: n.effectiveCalls,
        elapsed: formatDurationMs(n.elapsedMs),
      }),
    );
  };

  const inputJson = () => redactJsonForDisplay(props.run.request.input);
  const errorLogs = createMemo(() => props.logs.filter((rec) => rec.level === 'error' || rec.level === 'warn'));
  const visibleLogs = createMemo(() => (props.logFilter === 'errors' ? errorLogs() : props.logs));

  const stripSummary = () => {
    const parts = [t('desktop.operations.technicalAudit')];
    if (routingText()) parts.push(t('desktop.operations.routing'));
    if (usageText()) parts.push(t('desktop.operations.usage'));
    else if (timingText()) parts.push(t('desktop.operations.latency'));
    if (pacingItems().length > 0) parts.push(t('desktop.operations.pacingAdvisory'));
    if (props.logs.length > 0) parts.push(t('desktop.operations.correlatedRuntimeLogs', { count: props.logs.length }));
    return parts.join(' · ');
  };

  async function copyInputs() {
    const value = inputJson();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedInput(true);
      setTimeout(() => setCopiedInput(false), 1500);
    } catch {
      // Ignore clipboard failure without focus.
    }
  }

  return (
    <section class="run-audit-section" aria-label={t('desktop.operations.technicalAudit')}>
      <button
        type="button"
        class="run-disclosure-strip is-audit"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle(!props.open)}
      >
        <span class="run-disclosure-strip-main">
          <Icon name="terminal" />
          <span class="run-disclosure-strip-label">{stripSummary()}</span>
        </span>
        <span class="run-disclosure-strip-trailing">
          <span>{props.open ? t('desktop.operations.collapse') : t('desktop.operations.expand')}</span>
          <Icon name={props.open ? 'up' : 'down'} />
        </span>
      </button>

      <Show when={props.open}>
        <div class="run-audit-panel">
          <div class="run-audit-metrics">
            <div class="run-audit-metric">
              <span class="muted">{t('desktop.base.modelUsed')}</span>
              <strong>{modelText()}</strong>
            </div>
            <Show when={routingText()}>
              <div class="run-audit-metric">
                <span class="muted">{t('desktop.operations.routing')}</span>
                <strong>{routingText()}</strong>
              </div>
            </Show>
            <Show when={usageText()}>
              <div class="run-audit-metric">
                <span class="muted">{t('desktop.operations.usage')}</span>
                <strong>{usageText()}</strong>
              </div>
            </Show>
            <Show when={timingText()}>
              <div class="run-audit-metric">
                <span class="muted">{t('desktop.operations.latency')}</span>
                <strong>{timingText()}</strong>
              </div>
            </Show>
            <div class="run-audit-metric">
              <span class="muted">{t('desktop.base.started')}</span>
              <strong>{timestamp(props.run.startedAt ?? props.run.createdAt, language())}</strong>
            </div>
            <Show when={props.run.endedAt}>
              <div class="run-audit-metric">
                <span class="muted">{t('desktop.operations.finished')}</span>
                <strong>{timestamp(props.run.endedAt, language())}</strong>
              </div>
            </Show>
            <Show when={props.run.modelRetryAt}>
              <div class="run-audit-metric">
                <span class="muted">{t('desktop.operations.earliestQuotaReset')}</span>
                <strong>{timestamp(props.run.modelRetryAt, language())}</strong>
              </div>
            </Show>
            <Show when={pacingItems().length > 0}>
              <div class="run-audit-metric" data-testid="run-audit-pacing" style={{ 'grid-column': '1 / -1' }}>
                <span class="muted">{t('desktop.operations.pacingAdvisory')}</span>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                  <For each={pacingItems()}>
                    {(item) => <strong style={{ 'font-variant-numeric': 'tabular-nums' }}>{item}</strong>}
                  </For>
                </div>
              </div>
            </Show>
          </div>

          <Show when={props.logs.length > 0}>
            <div class="run-audit-logs-block">
              <div class="run-audit-logs-bar">
                <div class="run-audit-logs-bar-left">
                  <span class="run-audit-subhead">
                    {t('desktop.operations.correlatedRuntimeLogs', { count: props.logs.length })}
                  </span>
                  <ChoiceGroup<'all' | 'errors'>
                    label={t('desktop.operations.correlatedRuntimeLogs', { count: props.logs.length })}
                    value={props.logFilter}
                    items={[
                      { value: 'all', label: t('desktop.operations.allLogs') },
                      {
                        value: 'errors',
                        label: t('desktop.operations.errorsAndWarnings', { count: errorLogs().length }),
                      },
                    ]}
                    onChange={props.onLogFilterChange}
                  />
                </div>
                <Show when={props.canExportDiagnostics !== false}>
                  <Action icon="upload" onClick={props.onExportDiagnostics}>
                    {t('desktop.operations.exportDiagnosticsBundle')}
                  </Action>
                </Show>
              </div>
              <Show
                when={visibleLogs().length > 0}
                fallback={<p class="muted run-audit-empty">{t('desktop.operations.noErrorLogs')}</p>}
              >
                <div class="run-audit-log-scroll">
                  <For each={visibleLogs()}>
                    {(rec) => (
                      <div class="run-audit-log-row">
                        <span class="run-audit-log-time">{rec.iso.slice(11, 23)}</span>
                        <span class={`run-audit-log-lvl is-${rec.level}`}>{rec.level}</span>
                        <span class="run-audit-log-scope" title={rec.scope}>
                          {rec.scope}
                        </span>
                        <span class="run-audit-log-msg">
                          {rec.msg}
                          <Show when={rec.ctx?.errRef}>
                            <span class="run-audit-log-ref">{rec.ctx!.errRef}</span>
                          </Show>
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          <Show when={props.logs.length === 0 && props.canExportDiagnostics !== false}>
            <div class="run-audit-export-row">
              <Action icon="upload" onClick={props.onExportDiagnostics}>
                {t('desktop.operations.exportDiagnosticsBundle')}
              </Action>
            </div>
          </Show>

          <div class="run-audit-subdisclosures">
            <Show when={inputJson()}>
              <div class="run-audit-subblock">
                <div class="run-audit-subtrigger-row">
                  <button
                    type="button"
                    class="run-audit-subtrigger"
                    aria-expanded={inputsOpen() ? 'true' : 'false'}
                    onClick={() => setInputsOpen((v) => !v)}
                  >
                    <Icon name={inputsOpen() ? 'down' : 'next'} />
                    <span>{t('desktop.operations.inputSnapshot')}</span>
                  </button>
                  <Show when={inputsOpen()}>
                    <button type="button" class="text-link run-mini-link" onClick={() => void copyInputs()}>
                      {copiedInput() ? t('common.action.copied') : t('common.action.copy')}
                    </button>
                  </Show>
                </div>
                <Show when={inputsOpen()}>
                  <pre class="run-code-mini run-code-bounded">{inputJson()}</pre>
                </Show>
              </div>
            </Show>

            <div class="run-audit-subblock">
              <button
                type="button"
                class="run-audit-subtrigger"
                aria-expanded={eventsOpen() ? 'true' : 'false'}
                onClick={() => setEventsOpen((v) => !v)}
              >
                <Icon name={eventsOpen() ? 'down' : 'next'} />
                <span>
                  {t('desktop.operations.rawStatusEvents', { count: events().length || props.run.lastSeq || 0 })}
                </span>
              </button>
              <Show when={eventsOpen()}>
                <Loading active={eventLoading()} />
                <ErrorNotice error={eventError()} onRetry={() => setRetryCount((n) => n + 1)} />
                <Show
                  when={events().length > 0}
                  fallback={<p class="muted run-audit-empty">{t('desktop.base.noRunEvents')}</p>}
                >
                  <ol class="run-raw-events">
                    <For each={events()}>
                      {(event) => (
                        <li>
                          <span class="run-raw-event-seq">#{event.seq}</span>
                          <span class="run-raw-event-type">{event.type}</span>
                          <Show when={typeof event.payload.status === 'string'}>
                            <Status value={event.payload.status as string} />
                          </Show>
                        </li>
                      )}
                    </For>
                  </ol>
                </Show>
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}
