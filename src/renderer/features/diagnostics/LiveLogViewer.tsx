import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { LogLevel, LogRecord, LogStream, TailLogsResponse } from '../../../shared/diagnostics';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty } from '../../ui/components';
import { createVirtualWindow } from '../../ui/createVirtualizer';
import './diagnostics.css';

const PREVIEW_LOGS: readonly LogRecord[] = [
  {
    seq: 1,
    ts: Date.now() - 12_000,
    iso: new Date(Date.now() - 12_000).toISOString(),
    level: 'info',
    stream: 'app',
    proc: 'main',
    scope: 'startup-diagnostics',
    msg: 'Diagnostics initialized',
    data: { level: 'info', recentCrashDumpCount: 0 },
  },
  {
    seq: 2,
    ts: Date.now() - 5_000,
    iso: new Date(Date.now() - 5_000).toISOString(),
    level: 'info',
    stream: 'runtime',
    proc: 'main',
    scope: 'runtime:runs',
    msg: 'Run succeeded',
    ctx: { runId: 'run-demo-01' },
    data: { durationMs: 1420, ttftMs: 310, harness: 'codex' },
  },
  {
    seq: 3,
    ts: Date.now() - 1_500,
    iso: new Date(Date.now() - 1_500).toISOString(),
    level: 'warn',
    stream: 'runtime',
    proc: 'child',
    scope: 'mcp:stdio',
    msg: 'MCP JSON-RPC error response',
    ctx: { runId: 'run-demo-02', errRef: 'mcp/JSONRPC_-32602' },
    data: { method: 'tools/call', jsonrpcCode: -32602 },
  },
];

export function LiveLogViewer(props: { desktop?: boolean; initialRunId?: string }) {
  const { tr } = usePreferences();
  const [records, setRecords] = createSignal<LogRecord[]>(props.desktop ? [] : [...PREVIEW_LOGS]);
  const [stream, setStream] = createSignal<LogStream | 'all'>('all');
  const [level, setLevel] = createSignal<LogLevel>('debug');
  const [query, setQuery] = createSignal(props.initialRunId ?? '');
  const [paused, setPaused] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const [selectedSeq, setSelectedSeq] = createSignal<number | undefined>();
  const [droppedCount, setDroppedCount] = createSignal(0);
  const [copiedSeq, setCopiedSeq] = createSignal<number | undefined>();

  let lastSeq = 0;

  const [debouncedQuery, setDebouncedQuery] = createSignal('');

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 200);
      onCleanup(() => clearTimeout(timer));
    },
  );

  async function poll(reset = false) {
    if (!props.desktop) return;
    if (reset) {
      lastSeq = 0;
    }
    try {
      const res = await invoke<TailLogsResponse>('diagnostics.tail', {
        afterSeq: reset ? 0 : lastSeq,
        stream: stream(),
        level: level(),
        query: debouncedQuery().trim() || undefined,
        limit: 250,
      });
      setDroppedCount(res.droppedCount);
      if (reset) {
        setRecords(res.records);
      } else if (res.records.length > 0) {
        setRecords((prev) => [...prev, ...res.records].slice(-400));
      }
      lastSeq = Math.max(lastSeq, res.seq);
    } catch {
      // Transient polling errors do not disrupt the view.
    }
  }

  createEffect(
    () => ({ stream: stream(), level: level(), query: debouncedQuery() }),
    () => {
      if (!props.desktop) return;
      void poll(true);
    },
  );

  createEffect(
    () => ({ desktop: props.desktop, paused: paused() }),
    ({ desktop, paused: isPaused }) => {
      if (!desktop || isPaused) return;
      const timer = setInterval(() => {
        void poll(false);
      }, 1_200);
      onCleanup(() => clearInterval(timer));
    },
  );

  const visibleRecords = createMemo(() => {
    if (props.desktop) return [...records()].reverse();
    const q = debouncedQuery().trim().toLowerCase();
    return [...records()]
      .filter(
        (rec) =>
          (stream() === 'all' || rec.stream === stream()) &&
          (!q || `${rec.scope} ${rec.msg} ${rec.ctx?.runId ?? ''} ${rec.ctx?.errRef ?? ''}`.toLowerCase().includes(q)),
      )
      .reverse();
  });

  const logVirtual = createVirtualWindow({
    count: () => visibleRecords().length,
    estimateItemHeight: 34,
    overscan: 16,
    threshold: 80,
  });

  const renderedRecords = createMemo(() => {
    const all = visibleRecords();
    const range = logVirtual.range();
    return range.virtualized ? all.slice(range.startIndex, range.endIndex) : all;
  });

  function copyRecord(rec: LogRecord, event: MouseEvent) {
    event.stopPropagation();
    try {
      void navigator.clipboard?.writeText(JSON.stringify(rec, null, 2));
      setCopiedSeq(rec.seq);
      setTimeout(() => setCopiedSeq(undefined), 1_500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div class="diag-section">
      <div class="diag-section-head">
        <h3>{tr('Live log stream', '实时日志查看器')}</h3>
        <div class="diag-toolbar">
          <Action onClick={() => setPaused((p) => !p)}>
            {paused() ? tr('Resume', '继续刷新') : tr('Pause', '暂停')}
          </Action>
          <Action
            onClick={() => {
              setRecords([]);
            }}
          >
            {tr('Clear view', '清屏')}
          </Action>
          <Action onClick={() => setExpanded((e) => !e)}>
            {expanded() ? tr('Compact height', '收起高度') : tr('Expand', '展开高度')}
          </Action>
        </div>
      </div>

      <div class="diag-toolbar">
        <select
          class="diag-select"
          aria-label={tr('Log stream', '日志流')}
          value={stream()}
          onChange={(e) => setStream(e.currentTarget.value as LogStream | 'all')}
        >
          <option value="all">{tr('All streams', '全部流')}</option>
          <option value="app">{tr('App & IPC', '应用与 IPC')}</option>
          <option value="runtime">{tr('Models, MCP & Tools', '模型、MCP 与工具')}</option>
        </select>

        <select
          class="diag-select"
          aria-label={tr('Minimum level', '最低级别')}
          value={level()}
          onChange={(e) => setLevel(e.currentTarget.value as LogLevel)}
        >
          <option value="trace">TRACE+</option>
          <option value="debug">DEBUG+</option>
          <option value="info">INFO+</option>
          <option value="warn">WARN+</option>
          <option value="error">ERROR+</option>
        </select>

        <input
          type="search"
          class="diag-search"
          value={query()}
          placeholder={tr('Filter by scope, keyword, runId, or error ref…', '按模块、关键字、runId 或错误参考码筛选…')}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
      </div>

      <Show when={droppedCount() > 0}>
        <div class="diag-banner" role="status">
          <span>
            {tr(
              `${droppedCount()} log lines were dropped under disk backpressure to protect UI responsiveness.`,
              `磁盘写入背压期间丢弃了 ${droppedCount()} 条日志以保障主进程流畅运行。`,
            )}
          </span>
        </div>
      </Show>

      <Show
        when={visibleRecords().length > 0}
        fallback={<Empty icon="terminal" compact label={tr('No matching log records yet', '暂无匹配的实时日志')} />}
      >
        <div
          class={expanded() ? 'diag-log-list expanded' : 'diag-log-list'}
          role="log"
          aria-live="off"
          ref={(el) => logVirtual.bindScrollElement(el)}
        >
          <Show when={logVirtual.range().topSpacerPx > 0}>
            <div style={{ height: `${logVirtual.range().topSpacerPx}px`, 'flex-shrink': '0' }} aria-hidden="true" />
          </Show>
          <For each={renderedRecords()} keyed={(rec) => rec.seq}>
            {(recAccessor) => {
              const isSelected = () => selectedSeq() === recAccessor().seq;
              return (
                <button
                  type="button"
                  class="diag-log-row"
                  onClick={() => setSelectedSeq(isSelected() ? undefined : recAccessor().seq)}
                >
                  <div class="diag-log-main">
                    <span class="diag-log-time">{recAccessor().iso.slice(11, 23)}</span>
                    <span>
                      <span class={`diag-badge ${recAccessor().level}`}>{recAccessor().level}</span>
                    </span>
                    <span class="diag-log-scope" title={recAccessor().scope}>
                      {recAccessor().scope}
                    </span>
                    <span class="diag-log-msg">
                      {recAccessor().msg}
                      <Show when={recAccessor().ctx?.errRef || recAccessor().ctx?.runId}>
                        <span class="diag-log-meta">
                          <Show when={recAccessor().ctx?.errRef}>
                            <span>{recAccessor().ctx!.errRef}</span>
                          </Show>
                          <Show when={recAccessor().ctx?.runId}>
                            <span>run:{recAccessor().ctx!.runId!.slice(0, 8)}</span>
                          </Show>
                        </span>
                      </Show>
                    </span>
                  </div>
                  <Show when={isSelected()}>
                    <div onClick={(e) => e.stopPropagation()}>
                      <div class="diag-log-detail-head">
                        <span>
                          {recAccessor().iso} · {recAccessor().stream} · {recAccessor().proc}
                        </span>
                        <Action icon="copy" onClick={(e) => copyRecord(recAccessor(), e)}>
                          {copiedSeq() === recAccessor().seq ? tr('Copied', '已复制') : tr('Copy JSON', '复制 JSON')}
                        </Action>
                      </div>
                      <pre class="diag-log-detail">{JSON.stringify(recAccessor(), null, 2)}</pre>
                    </div>
                  </Show>
                </button>
              );
            }}
          </For>
          <Show when={logVirtual.range().bottomSpacerPx > 0}>
            <div style={{ height: `${logVirtual.range().bottomSpacerPx}px`, 'flex-shrink': '0' }} aria-hidden="true" />
          </Show>
        </div>
      </Show>
    </div>
  );
}
