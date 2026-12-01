/**
 * Lightweight structured performance trace recorder (`logs/trace.ndjson`).
 *
 * Captures bounded timing spans for startup stages, slow/failed IPC calls, and
 * run executions, flushes asynchronously in 1-second batches, rotates above 5 MB,
 * and computes P50 / P95 / Max aggregate summaries for `logs/trace-summary.json`
 * without ever storing user text or secrets.
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { TraceCategory, TraceSpanRecord, TraceSummaryEntry, TraceSummarySnapshot } from '../../shared/diagnostics';

const MAX_IN_MEMORY_SPANS = 500;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const FLUSH_DEBOUNCE_MS = 1_000;

export interface CreateTraceRecorderOptions {
  logDir: string;
  now?: () => number;
  maxFileBytes?: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return Math.round(sorted[0]!);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;
  return Math.round(sorted[lo]! * (1 - weight) + sorted[hi]! * weight);
}

export function createTraceRecorder(options: CreateTraceRecorderOptions) {
  const now = options.now ?? Date.now;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const tracePath = join(options.logDir, 'trace.ndjson');
  const rotatedPath = join(options.logDir, 'trace.ndjson.1');
  const ring: TraceSpanRecord[] = [];
  let pendingLines: string[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function flush(): void {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (!pendingLines.length) return;
    const chunk = `${pendingLines.join('\n')}\n`;
    pendingLines = [];
    try {
      mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
      if (existsSync(tracePath)) {
        const size = statSync(tracePath).size;
        if (size + Buffer.byteLength(chunk, 'utf8') > maxFileBytes) {
          rmSync(rotatedPath, { force: true });
          renameSync(tracePath, rotatedPath);
        }
      }
      appendFileSync(tracePath, chunk, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Never allow trace disk errors to disturb desktop operation.
    }
  }

  function scheduleFlush(): void {
    if (closed || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flush();
    }, FLUSH_DEBOUNCE_MS);
    flushTimer.unref?.();
  }

  function record(span: {
    category: TraceCategory;
    name: string;
    durationMs: number;
    ok?: boolean;
    errorCode?: string;
  }): void {
    if (closed) return;
    const durationMs =
      Number.isFinite(span.durationMs) && span.durationMs >= 0 ? Math.round(span.durationMs * 10) / 10 : 0;
    const entry: TraceSpanRecord = {
      ts: now(),
      category: span.category,
      name: span.name.slice(0, 120),
      durationMs,
      ok: span.ok !== false,
      ...(span.errorCode ? { errorCode: span.errorCode.slice(0, 80) } : {}),
    };
    ring.push(entry);
    if (ring.length > MAX_IN_MEMORY_SPANS) {
      ring.shift();
    }
    pendingLines.push(JSON.stringify(entry));
    if (pendingLines.length >= 40) {
      flush();
    } else {
      scheduleFlush();
    }
  }

  function summarize(): TraceSummarySnapshot {
    const groups = new Map<
      string,
      { category: TraceCategory; name: string; durations: number[]; errorCount: number }
    >();
    for (const span of ring) {
      const key = `${span.category}:${span.name}`;
      const acc = groups.get(key) ?? {
        category: span.category,
        name: span.name,
        durations: [],
        errorCount: 0,
      };
      acc.durations.push(span.durationMs);
      if (!span.ok) acc.errorCount += 1;
      groups.set(key, acc);
    }
    const entries: TraceSummaryEntry[] = [...groups.values()]
      .map((group) => {
        const sorted = [...group.durations].sort((a, b) => a - b);
        const count = sorted.length;
        return {
          category: group.category,
          name: group.name,
          count,
          errorCount: group.errorCount,
          errorRate: count > 0 ? Math.round((group.errorCount / count) * 1000) / 1000 : 0,
          p50Ms: percentile(sorted, 0.5),
          p95Ms: percentile(sorted, 0.95),
          maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
        };
      })
      .sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count);

    return {
      generatedAt: now(),
      totalSpans: ring.length,
      entries,
    };
  }

  function close(): void {
    flush();
    closed = true;
  }

  return {
    record,
    summarize,
    flush,
    close,
    getSpans: () => [...ring],
  };
}

export type TraceRecorder = ReturnType<typeof createTraceRecorder>;
