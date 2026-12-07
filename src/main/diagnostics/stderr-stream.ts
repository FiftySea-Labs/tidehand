/**
 * Child-process stderr diagnostic stream.
 *
 * Strips ANSI escape codes, reassembles multi-line JSON / indented diagnostic blocks,
 * bounds in-memory pending bytes to prevent OOM on noisy processes, redacts every emitted
 * record before it leaves the stream, and keeps a rolling tail ring buffer for error context.
 */

import { redactText } from './redact';

const DEFAULT_PENDING_LIMIT = 64 * 1024;
const DEFAULT_LINE_LIMIT = 2_000;
const DEFAULT_RING_SIZE = 20;

const ESC = String.fromCharCode(27);
const ANSI_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${ESC}\\u0007]*(?:\\u0007|${ESC}\\\\)|[@-Z\\\\-_])`,
  'gu',
);

const NODE_PROCESS_WARNING_RE =
  /^(?:\(node:\d+\) (?:\[[\w-]+\] )?\w*Warning: |\(Use `[^`\n]+ --trace-(?:warnings|deprecation) \.\.\.` to show where the warning was created\))/u;

function isBenignNodeWarningRecord(record: string): boolean {
  const lines = record.split('\n');
  return (
    lines.length > 0 &&
    lines.every((part) => {
      const trimmed = part.trim();
      return !trimmed || NODE_PROCESS_WARNING_RE.test(trimmed);
    })
  );
}

export interface DiagnosticStream {
  push(chunk: string | Buffer): void;
  flush(): void;
  recentLines(limit?: number): string[];
}

export interface DiagnosticStreamOptions {
  emit(message: string): void;
  redact?: (value: string) => string;
  pendingLimit?: number;
  lineLimit?: number;
  ringSize?: number;
}

export function createDiagnosticStream(options: DiagnosticStreamOptions): DiagnosticStream {
  const pendingLimit = options.pendingLimit ?? DEFAULT_PENDING_LIMIT;
  const lineLimit = options.lineLimit ?? DEFAULT_LINE_LIMIT;
  const ringSize = options.ringSize ?? DEFAULT_RING_SIZE;
  const redact = options.redact ?? ((value: string) => redactText(value, { maxLength: lineLimit }));

  const ring: string[] = [];
  let pending = '';
  let cursor = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let quote = '"';
  let dropping = false;

  function resetScan(): void {
    cursor = 0;
    depth = 0;
    inString = false;
    escaped = false;
  }

  function emitRecord(raw: string): void {
    const cleaned = raw.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').trim();
    if (!cleaned) return;
    const redacted = redact(cleaned);
    const bounded =
      redacted.length > lineLimit ? `${redacted.slice(0, lineLimit)}…[truncated:${redacted.length}]` : redacted;
    if (!bounded) return;
    if (!isBenignNodeWarningRecord(bounded)) {
      ring.push(bounded);
      if (ring.length > ringSize) ring.shift();
    }
    options.emit(bounded);
  }

  function takeRecord(end: number): void {
    if (!dropping) emitRecord(pending.slice(0, end));
    dropping = false;
    pending = pending.slice(end + 1);
    resetScan();
  }

  function scan(): void {
    while (cursor < pending.length) {
      const ch = pending[cursor];
      if (depth > 0) {
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === quote) inString = false;
        } else if (ch === '"') {
          inString = true;
          quote = ch;
        } else if (ch === '{' || ch === '[') {
          depth += 1;
        } else if (ch === '}' || ch === ']') {
          depth -= 1;
        }
        cursor += 1;
        continue;
      }

      if (ch === '\n') {
        takeRecord(cursor);
        continue;
      }
      if (ch === '{' || ch === '[') {
        const next = pending[cursor + 1];
        if (next === '\n' || next === '\r' || next === '"' || next === '{' || next === '[' || next === ' ') {
          depth = 1;
        }
      }
      cursor += 1;
    }
  }

  return {
    push(chunk) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;
      pending += text;
      scan();
      if (pending.length <= pendingLimit) return;
      if (!dropping) emitRecord(pending);
      pending = '';
      resetScan();
      dropping = true;
    },
    flush() {
      const rest = dropping ? '' : pending;
      pending = '';
      dropping = false;
      resetScan();
      if (rest) emitRecord(rest);
    },
    recentLines(limit = ringSize) {
      return ring.slice(-Math.max(0, limit));
    },
  };
}
