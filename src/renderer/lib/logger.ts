/**
 * Renderer-side structured logger with batched IPC forwarding to the main process.
 *
 * - In development, mirrors logs to DevTools (`debug`/`trace` via `console.debug`
 *   so default DevTools verbosity stays clean).
 * - Batches entries every 250 ms (or 20 entries) over `window.tidehand.logBatch`
 *   so logging never floods IPC.
 * - Installs global `window.error` and `unhandledrejection` listeners to capture
 *   renderer crashes and unexpected rejections automatically.
 */

import type { LogCorrelationContext, LogLevel, RendererLogEntry } from '../../shared/diagnostics';

const isProd = import.meta.env.PROD;
const BATCH_FLUSH_MS = 250;
const BATCH_MAX_SIZE = 20;
const MAX_MSG_CHARS = 1_000;

let queue: RendererLogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let handlersInstalled = false;

function serializeValue(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message.slice(0, MAX_MSG_CHARS),
      ...(value.stack ? { stack: value.stack.slice(0, 2_000) } : {}),
    };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value: String(value).slice(0, MAX_MSG_CHARS) };
}

function flushBatch(): void {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  try {
    window.tidehand?.logBatch?.(batch);
  } catch {
    // Bridge unavailable in web preview mode.
  }
}

function enqueue(entry: RendererLogEntry): void {
  queue.push(entry);
  if (queue.length >= BATCH_MAX_SIZE) {
    flushBatch();
    return;
  }
  if (flushTimer === undefined) {
    flushTimer = setTimeout(flushBatch, BATCH_FLUSH_MS);
  }
}

function devMirror(level: LogLevel, scope: string, msg: string, data?: unknown): void {
  if (isProd) return;
  const tag = `[${level}] [r:${scope}]`;
  const args = data === undefined ? [tag, msg] : [tag, msg, data];
  if (level === 'error' || level === 'fatal') console.error(...args);
  else if (level === 'warn') console.warn(...args);
  else if (level === 'trace' || level === 'debug') console.debug(...args);
  else console.log(...args);
}

export interface RendererLogger {
  trace(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  debug(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  info(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  warn(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  error(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
  fatal(msg: string, data?: unknown, ctx?: LogCorrelationContext): void;
}

export function createRendererLogger(scope: string): RendererLogger {
  const emit = (level: LogLevel, msg: string, data?: unknown, ctx?: LogCorrelationContext) => {
    const cleanMsg = msg.slice(0, MAX_MSG_CHARS);
    devMirror(level, scope, cleanMsg, data);
    enqueue({
      level,
      scope,
      msg: cleanMsg,
      ...(ctx ? { ctx } : {}),
      ...(data !== undefined ? { data: serializeValue(data) } : {}),
    });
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

/**
 * Installs global renderer error and unhandled rejection handlers once.
 */
export function installRendererDiagnostics(): void {
  if (handlersInstalled || typeof window === 'undefined') return;
  handlersInstalled = true;
  const errLog = createRendererLogger('error-boundary');

  window.addEventListener('error', (event) => {
    const err = event.error instanceof Error ? event.error : undefined;
    errLog.error(
      event.message || 'Uncaught renderer error',
      event.error ?? { filename: event.filename, lineno: event.lineno, colno: event.colno },
      { errRef: 'renderer/WINDOW_ERROR' },
    );
    flushBatch();
    void window.tidehand
      ?.invoke?.('telemetry.reportRendererCrash', {
        name: err?.name ?? 'WindowError',
        message: event.message || err?.message || 'Uncaught renderer error',
        stack: err?.stack,
        mechanism: 'renderer.window_error',
        errRef: 'renderer/WINDOW_ERROR',
      })
      .catch(() => {});
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const err = reason instanceof Error ? reason : undefined;
    const message = err ? err.message : String(reason ?? 'Unhandled rejection');
    errLog.error(`Unhandled promise rejection: ${message}`, reason, { errRef: 'renderer/UNHANDLED_REJECTION' });
    flushBatch();
    void window.tidehand
      ?.invoke?.('telemetry.reportRendererCrash', {
        name: err?.name ?? 'UnhandledRejection',
        message,
        stack: err?.stack,
        mechanism: 'renderer.unhandled_rejection',
        errRef: 'renderer/UNHANDLED_REJECTION',
      })
      .catch(() => {});
  });

  window.addEventListener('pagehide', flushBatch);
}
