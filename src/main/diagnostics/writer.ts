/**
 * Bounded asynchronous NDJSON log writer with daily + size rollover and dual retention cleanup.
 *
 * Guarantees:
 * - Never blocks the Electron main event loop with synchronous hot-path writes;
 * - Enforces hard in-flight byte (4 MiB) and record (4,096) caps so error storms or slow/full
 *   disks never cause OOM;
 * - Rolls over daily (local YYYY-MM-DD) and when a single file reaches 10 MiB;
 * - Enforces both retention-day cap and total directory size cap (default 14 days / 100 MiB).
 */

import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { LogStream } from '../../shared/diagnostics';

const MAX_INFLIGHT_BYTES = 4 * 1024 * 1024;
const MAX_INFLIGHT_RECORDS = 4_096;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const ERROR_BACKOFF_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function localDateKey(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localIsoTimestamp(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

interface StreamSlot {
  dateKey: string;
  part: number;
  filePath: string;
  bytesWritten: number;
  stream: WriteStream;
}

export interface BoundedLogWriterOptions {
  logDir: string;
  maxInflightBytes?: number;
  maxInflightRecords?: number;
  maxFileBytes?: number;
  now?: () => number;
}

const LOG_FILE_RE = /^(app|runtime|trace)-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.ndjson$/;

export class BoundedLogWriter {
  readonly logDir: string;
  private readonly maxInflightBytes: number;
  private readonly maxInflightRecords: number;
  private readonly maxFileBytes: number;
  private readonly now: () => number;

  private readonly slots = new Map<LogStream, StreamSlot>();
  private readonly closingStreams = new Set<WriteStream>();
  private inflightBytes = 0;
  private inflightRecords = 0;
  private dropped = 0;
  private backoffUntil = 0;
  private closed = false;

  constructor(options: BoundedLogWriterOptions) {
    this.logDir = options.logDir;
    this.maxInflightBytes = options.maxInflightBytes ?? MAX_INFLIGHT_BYTES;
    this.maxInflightRecords = options.maxInflightRecords ?? MAX_INFLIGHT_RECORDS;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.now = options.now ?? Date.now;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  private ensureDir(): boolean {
    try {
      mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      this.backoffUntil = this.now() + ERROR_BACKOFF_MS;
      return false;
    }
  }

  private resolvePartForDate(
    streamName: LogStream,
    dateKey: string,
  ): { part: number; bytes: number; filePath: string } {
    let highestPart = 0;
    try {
      for (const name of readdirSync(this.logDir)) {
        const match = LOG_FILE_RE.exec(name);
        if (!match || match[1] !== streamName || match[2] !== dateKey) continue;
        const part = match[3] ? Number(match[3]) : 0;
        if (part > highestPart) highestPart = part;
      }
    } catch {
      // Directory may be empty or unreadable; fall back to part 0.
    }
    const candidatePath = this.filePathFor(streamName, dateKey, highestPart);
    let existingSize = 0;
    try {
      existingSize = statSync(candidatePath).size;
    } catch {
      existingSize = 0;
    }
    if (existingSize >= this.maxFileBytes) {
      const nextPart = highestPart + 1;
      return { part: nextPart, bytes: 0, filePath: this.filePathFor(streamName, dateKey, nextPart) };
    }
    return { part: highestPart, bytes: existingSize, filePath: candidatePath };
  }

  private filePathFor(streamName: LogStream, dateKey: string, part: number): string {
    return join(
      this.logDir,
      part === 0 ? `${streamName}-${dateKey}.ndjson` : `${streamName}-${dateKey}.${part}.ndjson`,
    );
  }

  private openSlot(streamName: LogStream, dateKey: string, explicitPart?: number): StreamSlot | undefined {
    if (!this.ensureDir()) return undefined;
    const resolved =
      explicitPart === undefined
        ? this.resolvePartForDate(streamName, dateKey)
        : { part: explicitPart, bytes: 0, filePath: this.filePathFor(streamName, dateKey, explicitPart) };
    const ws = createWriteStream(resolved.filePath, { flags: 'a', encoding: 'utf8', mode: 0o600 });
    ws.on('error', () => {
      this.backoffUntil = this.now() + ERROR_BACKOFF_MS;
      const current = this.slots.get(streamName);
      if (current?.stream === ws) this.slots.delete(streamName);
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
    });
    const slot: StreamSlot = {
      dateKey,
      part: resolved.part,
      filePath: resolved.filePath,
      bytesWritten: resolved.bytes,
      stream: ws,
    };
    this.slots.set(streamName, slot);
    return slot;
  }

  private getSlot(streamName: LogStream, tsMs: number, nextBytes: number): StreamSlot | undefined {
    const dateKey = localDateKey(tsMs);
    const existing = this.slots.get(streamName);
    if (existing && !existing.stream.destroyed && !existing.stream.writableEnded) {
      if (existing.dateKey === dateKey && existing.bytesWritten + nextBytes <= this.maxFileBytes) {
        return existing;
      }
      const nextPart = existing.dateKey === dateKey ? existing.part + 1 : 0;
      const oldStream = existing.stream;
      this.closingStreams.add(oldStream);
      const untrack = () => {
        this.closingStreams.delete(oldStream);
      };
      oldStream.once('finish', untrack);
      oldStream.once('close', untrack);
      oldStream.once('error', untrack);
      try {
        oldStream.end();
      } catch {
        untrack();
      }
      this.slots.delete(streamName);
      return this.openSlot(streamName, dateKey, existing.dateKey === dateKey ? nextPart : undefined);
    }
    return this.openSlot(streamName, dateKey);
  }

  /**
   * Enqueues one NDJSON line. Returns false if dropped due to backpressure, backoff, or closed state.
   */
  writeLine(streamName: LogStream, line: string, tsMs = this.now()): boolean {
    if (this.closed) return false;
    if (tsMs < this.backoffUntil) {
      this.dropped += 1;
      return false;
    }
    const payload = line.endsWith('\n') ? line : `${line}\n`;
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (this.inflightBytes + bytes > this.maxInflightBytes || this.inflightRecords >= this.maxInflightRecords) {
      this.dropped += 1;
      return false;
    }
    const slot = this.getSlot(streamName, tsMs, bytes);
    if (!slot || slot.stream.destroyed || slot.stream.writableEnded || slot.stream.writableNeedDrain) {
      this.dropped += 1;
      return false;
    }
    this.inflightBytes += bytes;
    this.inflightRecords += 1;
    slot.bytesWritten += bytes;
    let settled = false;
    const done = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      this.inflightBytes = Math.max(0, this.inflightBytes - bytes);
      this.inflightRecords = Math.max(0, this.inflightRecords - 1);
      if (err) {
        this.backoffUntil = this.now() + ERROR_BACKOFF_MS;
      } else {
        this.backoffUntil = 0;
      }
    };
    try {
      slot.stream.write(payload, 'utf8', done);
      return true;
    } catch {
      done(new Error('write_failed'));
      this.dropped += 1;
      return false;
    }
  }

  /**
   * Lists existing NDJSON log files with size and modified time metadata.
   */
  listFiles(): Array<{
    name: string;
    path: string;
    stream: string;
    dateKey: string;
    part: number;
    bytes: number;
    mtimeMs: number;
  }> {
    const files: Array<{
      name: string;
      path: string;
      stream: string;
      dateKey: string;
      part: number;
      bytes: number;
      mtimeMs: number;
    }> = [];
    let entries: string[];
    try {
      entries = readdirSync(this.logDir);
    } catch {
      return files;
    }
    for (const name of entries) {
      const match = LOG_FILE_RE.exec(name);
      if (!match) continue;
      const fullPath = join(this.logDir, name);
      try {
        const info = statSync(fullPath);
        if (!info.isFile()) continue;
        files.push({
          name,
          path: fullPath,
          stream: match[1],
          dateKey: match[2],
          part: match[3] ? Number(match[3]) : 0,
          bytes: info.size,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        // Skip files removed concurrently.
      }
    }
    return files;
  }

  /**
   * Enforces both age retention (days) and total directory size cap (MiB), preserving active streams.
   */
  cleanup(retentionDays: number, maxTotalMb: number): { removedFiles: number; freedBytes: number } {
    const activePaths = new Set([...this.slots.values()].map((s) => s.filePath));
    const files = this.listFiles().sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.part - b.part);
    const cutoffDateKey = localDateKey(this.now() - Math.max(1, retentionDays) * DAY_MS);
    const maxBytes = Math.max(1, maxTotalMb) * 1024 * 1024;
    let totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    let removedFiles = 0;
    let freedBytes = 0;

    for (const file of files) {
      if (activePaths.has(file.path)) continue;
      const expired = file.dateKey < cutoffDateKey;
      const overCap = totalBytes > maxBytes;
      if (!expired && !overCap) continue;
      try {
        unlinkSync(file.path);
        totalBytes -= file.bytes;
        removedFiles += 1;
        freedBytes += file.bytes;
      } catch {
        // Ignore transient unlink errors.
      }
    }
    return { removedFiles, freedBytes };
  }

  /**
   * Removes all non-active historical log files on explicit user request.
   */
  clearHistory(): { removedFiles: number; freedBytes: number } {
    const activePaths = new Set([...this.slots.values()].map((s) => s.filePath));
    let removedFiles = 0;
    let freedBytes = 0;
    for (const file of this.listFiles()) {
      if (activePaths.has(file.path)) continue;
      try {
        unlinkSync(file.path);
        removedFiles += 1;
        freedBytes += file.bytes;
      } catch {
        // Ignore transient unlink errors.
      }
    }
    return { removedFiles, freedBytes };
  }

  diskStats(): { fileCount: number; diskUsageBytes: number } {
    const files = this.listFiles();
    return {
      fileCount: files.length,
      diskUsageBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    };
  }

  /**
   * Flushes and closes all active write streams with a bounded timeout for app quit.
   */
  async flushAndClose(timeoutMs = 1_500): Promise<void> {
    this.closed = true;
    const streams = [...[...this.slots.values()].map((slot) => slot.stream), ...this.closingStreams];
    this.slots.clear();
    if (!streams.length) return;
    await Promise.race([
      Promise.all(
        streams.map(
          (ws) =>
            new Promise<void>((resolve) => {
              if (ws.destroyed || ws.writableFinished) return resolve();
              ws.once('finish', () => resolve());
              ws.once('close', () => resolve());
              ws.once('error', () => resolve());
              try {
                ws.end();
              } catch {
                resolve();
              }
            }),
        ),
      ),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    this.closingStreams.clear();
  }
}
