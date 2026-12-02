import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { RunLogsResponse } from '../../../shared/diagnostics';
import type { Run, RunEvent } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { ErrorNotice, Loading, Status } from '../../ui/live';
import '../diagnostics/diagnostics.css';

type Receipt = { id: string; toolName: string; status: string; error?: string };
type Child = { id: string; childRunId: string; status: string; required: boolean; needsVerification?: boolean };

export function RunEvidence(props: { run: Run }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const receipts = createHostQuery<Receipt[]>(
    'tools.receipts',
    () => (remote.isRemote() ? undefined : { runId: props.run.id }),
    true,
  );
  const children = createHostQuery<Child[]>('runs.children', () => ({ runId: props.run.id }), true);
  const runLogs = createHostQuery<RunLogsResponse>(
    'diagnostics.queryRunLogs',
    () => (remote.isRemote() ? undefined : { runId: props.run.id, limit: 100 }),
    true,
  );
  const [events, setEvents] = createSignal<RunEvent[]>([]);
  const [eventError, setEventError] = createSignal<unknown>();
  const [eventLoading, setEventLoading] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  let currentId: string | undefined;
  let cursor = 0;
  let generation = 0;

  onCleanup(() => {
    ++generation;
  });
  createEffect(
    () => ({ runId: props.run.id, lastSeq: props.run.lastSeq, retry: retry() }),
    ({ runId, lastSeq }) => {
      const requested = ++generation;
      if (currentId !== runId) {
        currentId = runId;
        cursor = 0;
        setEvents([]);
      }
      if (lastSeq <= cursor) return;
      setEventLoading(cursor === 0);
      setEventError(undefined);
      void (async () => {
        try {
          while (requested === generation && cursor < lastSeq) {
            const entries = await invoke<RunEvent[]>('runs.events', { runId, afterSeq: cursor });
            if (requested !== generation) return;
            const newEvents = entries.filter((entry) => entry.runId === runId && entry.seq > cursor);
            if (!newEvents.length) break;
            cursor = Math.max(...newEvents.map((entry) => entry.seq));
            const readable = newEvents.filter((item) => !['delta', 'text_delta', 'text.delta'].includes(item.type));
            setEvents((before) => [...before, ...readable]);
          }
        } catch (error) {
          if (requested === generation) setEventError(error);
        } finally {
          if (requested === generation) setEventLoading(false);
        }
      })();
    },
  );

  return (
    <>
      <section>
        <h2>{t('desktop.base.execution')}</h2>
        <Loading active={eventLoading()} />
        <ErrorNotice error={eventError()} onRetry={() => setRetry((count) => count + 1)} />
        <Show when={events().length} fallback={<p class="muted">{t('desktop.base.noRunEvents')}</p>}>
          <ol class="timeline">
            <For each={events()}>
              {(event) => (
                <li>
                  <span>{event.type.replace(/[._-]+/g, ' ')}</span>
                  <Show when={typeof event.payload.status === 'string'}>
                    <Status value={event.payload.status as string} />
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </section>
      <Show when={receipts.data()?.length}>
        <section>
          <h2>{t('desktop.operations.toolReceipts')}</h2>
          <ul class="live-rows">
            <For each={receipts.data()}>
              {(item) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <strong>{item.toolName}</strong>
                    <Status value={item.status} />
                  </div>
                  <ErrorNotice error={item.error} />
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <ErrorNotice error={receipts.error()} onRetry={receipts.refresh} />
      <Show when={children.data()?.length}>
        <section>
          <h2>{t('desktop.operations.childRuns')}</h2>
          <ul class="live-rows">
            <For each={children.data()}>
              {(item) => (
                <li class="live-row">
                  <a class="text-link" href={href(`runs/${item.childRunId}`)}>
                    {item.required
                      ? t('desktop.operations.requiredChildRun')
                      : t('desktop.operations.optionalChildRun')}
                  </a>
                  <Status value={item.needsVerification ? 'unknown' : item.status} />
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <ErrorNotice error={children.error()} onRetry={children.refresh} />
      <Show when={runLogs.data()?.records.length}>
        <section>
          <details open={props.run.status === 'failed' || props.run.status === 'interrupted'}>
            <summary class="text-link">
              {t('desktop.operations.correlatedRuntimeLogs', { count: runLogs.data()!.records.length })}
            </summary>
            <div class="diag-log-list" style={{ 'margin-top': '8px' }}>
              <For each={runLogs.data()!.records}>
                {(rec) => (
                  <div class="diag-log-row" style={{ cursor: 'default' }}>
                    <div class="diag-log-main">
                      <span class="diag-log-time">{rec.iso.slice(11, 23)}</span>
                      <span>
                        <span class={`diag-badge ${rec.level}`}>{rec.level}</span>
                      </span>
                      <span class="diag-log-scope" title={rec.scope}>
                        {rec.scope}
                      </span>
                      <span class="diag-log-msg">
                        {rec.msg}
                        <Show when={rec.ctx?.errRef}>
                          <span class="diag-log-meta">
                            <span>{rec.ctx!.errRef}</span>
                          </span>
                        </Show>
                      </span>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </details>
        </section>
      </Show>
    </>
  );
}
