/**
 * Unified structured NDJSON logger for TideHand main process, child processes,
 * and renderer IPC forwarding.
 *
 * Features:
 * - Pre-write redaction through the unified redaction engine (never persists raw secrets);
 * - Automatic routing between `app` and `runtime` NDJSON streams;
 * - 2,000-record in-memory ring buffer for instant Live Tail and recent run lookup;
 * - Safe dev-mode terminal mirroring with EIO/EPIPE protection;
 * - Disk NDJSON fallback lookup for historical run diagnostics.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import {
  LOG_LEVEL_RANK,
  type LogCorrelationContext,
  type LogLevel,
  type LogProc,
  type LogRecord,
  type LogStream,
  type RendererLogEntry,
  type RunLogsResponse,
  type TailLogsQuery,
  type TailLogsResponse,
} from '../../shared/diagnostics';
import { redactText, redactValue } from './redact';
import { type BoundedLogWriter, localIsoTimestamp } from './writer';

const DEFAULT_RING_CAPACITY = 2_000;
const MAX_MSG_CHARS = 2_000;
const MAX_DATA_SERIALIZED_CHARS = 4_096;

const RUNTIME_SCOPE_PREFIXES = ['models', 'mcp', 'tools', 'browser', 'cua', 'dictation', 'child', 'runtime'];

function routeStream(scope: string, explicit?: LogStream): LogStream {
  if (explicit) return explicit;
  const root = scope.split(/[:/]/, 1)[0]?.toLowerCase() ?? '';
  return RUNTIME_SCOPE_PREFIXES.includes(root) ? 'runtime' : 'app';
}

export function parseLogLevel(raw: string | undefined, fallback: LogLevel): LogLevel {
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower in LOG_LEVEL_RANK) return lower as LogLevel;
  return fallback;
}

function parseDebugScopes(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function matchesScopePattern(scope: string, patterns: readonly string[]): boolean {
  if (!patterns.length) return false;
  const lower = scope.toLowerCase();
  return patterns.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('*')) return lower.startsWith(pattern.slice(0, -1));
    return lower === pattern || lower.startsWith(`${pattern}:`) || lower.startsWith(`${pattern}/`);
  });
}

export interface ScopedLogger {
  trace(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  debug(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  info(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  warn(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  error(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  fatal(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
}

export interface DiagnosticsLoggerOptions {
  writer?: BoundedLogWriter;
  level?: LogLevel;
  devMirror?: boolean;
  debugScopes?: string[];
  ringCapacity?: number;
  now?: () => number;
}

function guardStreamPipe(stream: NodeJS.WriteStream, onClosed: () => void): () => void {
  const onError = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EIO' || err.code === 'EPIPE') {
      onClosed();
      return;
    }
    throw err;
  };
  stream.on('error', onError);
  return () => {
    stream.off('error', onError);
  };
}

function sanitizeDataPayload(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cleaned = redactValue(raw);
  let record: Record<string, unknown>;
  if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    record = cleaned as Record<string, unknown>;
  } else {
    record = { value: cleaned };
  }
  try {
    const serialized = JSON.stringify(record);
    if (serialized.length <= MAX_DATA_SERIALIZED_CHARS) return record;
    return {
      truncated: true,
      originalBytes: serialized.length,
      preview: serialized.slice(0, MAX_DATA_SERIALIZED_CHARS),
    };
  } catch {
    return { unserializable: true };
  }
}

function sanitizeContext(ctx?: LogCorrelationContext): LogCorrelationContext | undefined {
  if (!ctx) return undefined;
  const clean: LogCorrelationContext = {};
  for (const [k, v] of Object.entries(ctx)) {
    if (typeof v === 'string' && v.trim()) {
      clean[k as keyof LogCorrelationContext] = redactText(v.trim(), { maxLength: 160 });
    }
  }
  return Object.keys(clean).length ? clean : undefined;
}

const logContextStorage = new AsyncLocalStorage<LogCorrelationContext>();

/**
 * Runs `fn` within an async log correlation scope (for example, binding `runId`,
 * `executorId`, and `sessionId` for all nested model, MCP, and tool logs).
 */
export function withLogContext<T>(ctx: LogCorrelationContext, fn: () => T): T {
  const outer = logContextStorage.getStore();
  const merged = sanitizeContext(outer ? { ...outer, ...ctx } : ctx);
  if (!merged) return fn();
  return logContextStorage.run(merged, fn);
}

/** Returns the active async log correlation context, if any. */
export function getLogContext(): LogCorrelationContext | undefined {
  const store = logContextStorage.getStore();
  return store ? { ...store } : undefined;
}

/**
 * Runs `fn` detached from any active async log correlation context.
 * Use when creating long-lived shared resources (such as pooled child
 * processes or local HTTP bridges) so callbacks do not permanently capture
 * the initiating turn's `runId`.
 */
export function withoutLogContext<T>(fn: () => T): T {
  return logContextStorage.exit(fn);
}

export class DiagnosticsLogger {
  private readonly writer?: BoundedLogWriter;
  private readonly ringCapacity: number;
  private readonly now: () => number;
  private level: LogLevel;
  private devMirror: boolean;
  private debugScopes: string[];
  private protocolTraceUntil = 0;
  private terminalClosed = false;
  private unguardStreams: Array<() => void> = [];
  private ring: LogRecord[] = [];
  private seq = 0;

  constructor(options: DiagnosticsLoggerOptions = {}) {
    this.writer = options.writer;
    this.level = options.level ?? parseLogLevel(process.env.TIDEHAND_LOG_LEVEL, 'info');
    this.devMirror = Boolean(options.devMirror);
    this.debugScopes = options.debugScopes ?? parseDebugScopes(process.env.TIDEHAND_DEBUG_SCOPES);
    this.ringCapacity = options.ringCapacity ?? DEFAULT_RING_CAPACITY;
    this.now = options.now ?? Date.now;
    if (this.devMirror) {
      this.unguardStreams.push(
        guardStreamPipe(process.stdout, () => {
          this.terminalClosed = true;
        }),
        guardStreamPipe(process.stderr, () => {
          this.terminalClosed = true;
        }),
      );
    }
  }

  getLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  setProtocolTraceUntil(until: number | undefined): void {
    this.protocolTraceUntil = typeof until === 'number' && Number.isFinite(until) && until > 0 ? until : 0;
  }

  isProtocolTraceActive(): boolean {
    return this.protocolTraceUntil > this.now();
  }

  protocolTrace(scope: string, msg: string, data?: unknown, ctx?: LogCorrelationContext): LogRecord | undefined {
    if (!this.isProtocolTraceActive()) return undefined;
    return this.emit({
      level: 'debug',
      scope,
      msg,
      stream: 'runtime',
      data,
      ctx,
      localOnly: true,
      forceEmit: true,
    });
  }

  getDroppedCount(): number {
    return this.writer?.droppedCount ?? 0;
  }

  getWriter(): BoundedLogWriter | undefined {
    return this.writer;
  }

  shouldLog(level: LogLevel, scope: string): boolean {
    if (LOG_LEVEL_RANK[level] >= LOG_LEVEL_RANK[this.level]) return true;
    if (
      this.debugScopes.length > 0 &&
      LOG_LEVEL_RANK[level] >= LOG_LEVEL_RANK.debug &&
      matchesScopePattern(scope, this.debugScopes)
    ) {
      return true;
    }
    return false;
  }

  emit(input: {
    level: LogLevel;
    scope: string;
    msg: string;
    proc?: LogProc;
    stream?: LogStream;
    ctx?: LogCorrelationContext;
    data?: unknown;
    localOnly?: boolean;
    forceEmit?: boolean;
  }): LogRecord | undefined {
    if (!input.forceEmit && !this.shouldLog(input.level, input.scope)) return undefined;
    const ts = this.now();
    const stream = routeStream(input.scope, input.stream);
    const proc: LogProc = input.proc ?? 'main';
    const ambientCtx = logContextStorage.getStore();
    const ctx = sanitizeContext(ambientCtx || input.ctx ? { ...ambientCtx, ...input.ctx } : undefined);
    const data = sanitizeDataPayload(input.data);
    const record: LogRecord = {
      seq: ++this.seq,
      ts,
      iso: localIsoTimestamp(ts),
      level: input.level,
      stream,
      proc,
      scope: redactText(input.scope, { maxLength: 80 }),
      msg: redactText(input.msg, { maxLength: MAX_MSG_CHARS }),
      ...(ctx ? { ctx } : {}),
      ...(data ? { data } : {}),
      ...(input.localOnly ? { localOnly: true } : {}),
    };

    this.ring.push(record);
    if (this.ring.length > this.ringCapacity) {
      this.ring.splice(0, this.ring.length - this.ringCapacity);
    }

    if (this.writer) {
      const diskRecord: LogRecord = { ...record };
      delete diskRecord.seq;
      this.writer.writeLine(stream, JSON.stringify(diskRecord), ts);
    }

    if (this.devMirror && !this.terminalClosed) {
      const levelTag = record.level.toUpperCase().padEnd(5, ' ');
      const runPart = record.ctx?.runId ? ` run=${record.ctx.runId.slice(0, 8)}` : '';
      const refPart = record.ctx?.errRef ? ` ref=${record.ctx.errRef}` : '';
      const line = `[${record.iso}] [${levelTag}] [${record.scope}]${runPart}${refPart} ${record.msg}\n`;
      try {
        if (record.level === 'error' || record.level === 'fatal' || record.level === 'warn') {
          process.stderr.write(line);
        } else {
          process.stdout.write(line);
        }
      } catch {
        this.terminalClosed = true;
      }
    }
    return record;
  }

  createLogger(scope: string, defaults?: { stream?: LogStream; proc?: LogProc }): ScopedLogger {
    const log = (level: LogLevel, msg: string, data?: unknown, ctx?: LogCorrelationContext) => {
      this.emit({ level, scope, msg, data, ctx, stream: defaults?.stream, proc: defaults?.proc });
    };
    return {
      trace: (msg, data, ctx) => log('trace', msg, data, ctx),
      debug: (msg, data, ctx) => log('debug', msg, data, ctx),
      info: (msg, data, ctx) => log('info', msg, data, ctx),
      warn: (msg, data, ctx) => log('warn', msg, data, ctx),
      error: (msg, data, ctx) => log('error', msg, data, ctx),
      fatal: (msg, data, ctx) => log('fatal', msg, data, ctx),
    };
  }

  ingestRendererLogs(entries: readonly RendererLogEntry[]): number {
    let accepted = 0;
    for (const entry of entries.slice(0, 50)) {
      if (!entry || typeof entry.msg !== 'string' || typeof entry.scope !== 'string') continue;
      const level = parseLogLevel(entry.level, 'info');
      const scope = entry.scope.startsWith('r:') ? entry.scope : `r:${entry.scope}`;
      if (
        this.emit({ level, scope, msg: entry.msg, proc: 'renderer', stream: 'app', ctx: entry.ctx, data: entry.data })
      ) {
        accepted += 1;
      }
    }
    return accepted;
  }

  tail(query: TailLogsQuery = {}): TailLogsResponse {
    const afterSeq = typeof query.afterSeq === 'number' && Number.isFinite(query.afterSeq) ? query.afterSeq : 0;
    const minRank = query.level ? LOG_LEVEL_RANK[query.level] : LOG_LEVEL_RANK.trace;
    const stream = query.stream && query.stream !== 'all' ? query.stream : undefined;
    const scopeFilter = query.scope?.trim().toLowerCase();
    const runIdFilter = query.runId?.trim();
    const textFilter = query.query?.trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, query.limit ?? 200));

    const matched: LogRecord[] = [];
    for (const record of this.ring) {
      if ((record.seq ?? 0) <= afterSeq) continue;
      if (LOG_LEVEL_RANK[record.level] < minRank) continue;
      if (stream && record.stream !== stream) continue;
      if (scopeFilter && !record.scope.toLowerCase().includes(scopeFilter)) continue;
      if (runIdFilter && record.ctx?.runId !== runIdFilter) continue;
      if (textFilter) {
        const hay =
          `${record.scope} ${record.msg} ${record.ctx?.errRef ?? ''} ${record.ctx?.runId ?? ''}`.toLowerCase();
        if (!hay.includes(textFilter)) continue;
      }
      matched.push(record);
    }
    return {
      seq: this.seq,
      droppedCount: this.getDroppedCount(),
      records: matched.slice(-limit),
    };
  }

  /**
   * Queries structured records correlated to a specific runId from both in-memory ring
   * and recent on-disk NDJSON files (for runs from prior sessions or older than ring window).
   */
  queryRunLogs(runId: string, limit = 200): RunLogsResponse {
    const cleanId = runId.trim();
    if (!cleanId) return { runId: '', records: [], truncated: false };
    const cap = Math.min(500, Math.max(1, limit));
    const byKey = new Map<string, LogRecord>();

    // 1. Scan recent disk files (last 7 days, newest first) if writer is configured.
    if (this.writer) {
      const files = this.writer
        .listFiles()
        .filter((f) => f.stream === 'runtime' || f.stream === 'app')
        .sort((a, b) => b.dateKey.localeCompare(a.dateKey) || b.part - a.part)
        .slice(0, 32);
      for (const file of files) {
        let raw: string;
        try {
          raw = readFileSync(file.path, 'utf8');
        } catch {
          continue;
        }
        if (!raw.includes(cleanId)) continue;
        for (const line of raw.split('\n')) {
          if (!line.includes(cleanId)) continue;
          try {
            const parsed = JSON.parse(line) as LogRecord;
            if (parsed.ctx?.runId !== cleanId) continue;
            const key = `${parsed.ts}|${parsed.scope}|${parsed.msg}`;
            byKey.set(key, parsed);
          } catch {
            // Skip malformed or partially flushed lines.
          }
        }
      }
    }

    // 2. Overlay in-memory ring buffer so brand-new unflushed records appear immediately.
    for (const record of this.ring) {
      if (record.ctx?.runId !== cleanId) continue;
      const key = `${record.ts}|${record.scope}|${record.msg}`;
      byKey.set(key, record);
    }

    const sorted = [...byKey.values()].sort((a, b) => a.ts - b.ts);
    const truncated = sorted.length > cap;
    return {
      runId: cleanId,
      records: truncated ? sorted.slice(-cap) : sorted,
      truncated,
    };
  }

  async close(): Promise<void> {
    for (const unguard of this.unguardStreams) unguard();
    this.unguardStreams = [];
    if (this.writer) await this.writer.flushAndClose();
  }
}

// ── Global Process Logger Singleton ──────────────────────────────────────────

let activeLogger = new DiagnosticsLogger();

export function setGlobalDiagnosticsLogger(logger: DiagnosticsLogger): void {
  activeLogger = logger;
}

export function getGlobalDiagnosticsLogger(): DiagnosticsLogger {
  return activeLogger;
}

export function logProtocolTrace(scope: string, msg: string, data?: unknown, ctx?: LogCorrelationContext): void {
  activeLogger.protocolTrace(scope, msg, data, ctx);
}

export function createLogger(scope: string, defaults?: { stream?: LogStream; proc?: LogProc }): ScopedLogger {
  // Always delegate through activeLogger so modules imported before init still write to the live logger.
  const emit = (level: LogLevel, msg: string, data?: unknown, ctx?: LogCorrelationContext) => {
    activeLogger.emit({ level, scope, msg, data, ctx, stream: defaults?.stream, proc: defaults?.proc });
  };
  return {
    trace: (msg, data, ctx) => emit('trace', msg, data, ctx),
    debug: (msg, data, ctx) => emit('debug', msg, data, ctx),
    info: (msg, data, ctx) => emit('info', msg, data, ctx),
    warn: (msg, data, ctx) => emit('warn', msg, data, ctx),
    error: (msg, data, ctx) => emit('error', msg, data, ctx),
    fatal: (msg, data, ctx) => emit('fatal', msg, data, ctx),
  };
}
