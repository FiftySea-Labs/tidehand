import { createReadStream, statSync } from 'node:fs';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { redactInlineSecrets } from '../../policy/redact';
import type { ContextMessage } from '../context';
import type { Message } from './types';

export const STREAMING_HISTORY_YIELD_INTERVAL = 256;
export const MAX_STREAMED_TAIL_DIGEST_CHARS = 3_200;
export const MAX_STREAMED_HISTORY_BYTES = 48 * 1024;

export type YieldFn = () => Promise<void>;

export const defaultYieldToEventLoop: YieldFn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

export interface StreamSessionHistoryOptions {
  store: Store;
  botId: string;
  sessionId: string;
  afterSeq?: number;
  maxSeq?: number;
  chunkSize?: number;
  yieldEvery?: number;
  yieldFn?: YieldFn;
  signal?: AbortSignal;
  /** Maximum retained message text payload in UTF-8 bytes (defaults to 48 KiB; pass Infinity to disable). */
  maxOutputBytes?: number;
  /** Optional fallback message loader for mock stores without SQLite `db`. */
  fallbackMessages?: () => Message[];
}

export interface StreamedSessionHistoryResult {
  readonly messages: ContextMessage[];
  readonly recordCount: number;
  readonly yieldCount: number;
  readonly cutpointMessageId?: string;
  readonly cutpointSeq: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly aborted: boolean;
}

function clipUtf8HeadTail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 16) return text.slice(0, Math.max(0, maxBytes));
  const ellipsis = '\n…\n';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  const budget = Math.max(8, maxBytes - ellipsisBytes);
  const headBudget = Math.floor(budget * 0.8);
  const tailBudget = budget - headBudget;
  const buf = Buffer.from(text, 'utf8');
  let headEnd = headBudget;
  while (headEnd > 0 && (buf[headEnd]! & 0xc0) === 0x80) headEnd -= 1;
  let tailStart = Math.max(headEnd, buf.length - tailBudget);
  while (tailStart < buf.length && (buf[tailStart]! & 0xc0) === 0x80) tailStart += 1;
  return `${buf.subarray(0, headEnd).toString('utf8')}${ellipsis}${buf.subarray(tailStart).toString('utf8')}`;
}

function toContextMessage(row: Message, maxSingleBytes: number): { msg: ContextMessage; bytes: number } {
  const text =
    Number.isFinite(maxSingleBytes) && Buffer.byteLength(row.text, 'utf8') > maxSingleBytes
      ? clipUtf8HeadTail(row.text, maxSingleBytes)
      : row.text;
  const bytes = Buffer.byteLength(text, 'utf8');
  return {
    msg: {
      id: row.id,
      seq: row.seq,
      role: row.role,
      text,
      ...(row.kind ? { kind: row.kind } : {}),
      createdAt: row.createdAt,
      ...(row.userMessageId ? { userMessageId: row.userMessageId } : {}),
      ...(row.attachments?.length ? { attachments: row.attachments } : {}),
    },
    bytes,
  };
}

/**
 * Reads persisted BOT session messages incrementally in bounded SQLite pages using
 * `idx_records_messages_session_seq`, yielding back to the event loop every `yieldEvery`
 * (default 256) records and bounding retained message payload to `maxOutputBytes` (default 48 KiB)
 * so large conversation histories never block the main process or spike memory.
 */
export async function streamSessionHistoryRecords(
  options: StreamSessionHistoryOptions,
): Promise<StreamedSessionHistoryResult> {
  const {
    store,
    botId,
    sessionId,
    afterSeq = 0,
    maxSeq = Number.MAX_SAFE_INTEGER,
    chunkSize = STREAMING_HISTORY_YIELD_INTERVAL,
    yieldEvery = STREAMING_HISTORY_YIELD_INTERVAL,
    yieldFn = defaultYieldToEventLoop,
    signal,
    maxOutputBytes = MAX_STREAMED_HISTORY_BYTES,
    fallbackMessages,
  } = options;

  const safeChunk = Math.max(1, Math.min(1024, Math.trunc(chunkSize)));
  const safeYieldEvery = Math.max(1, Math.trunc(yieldEvery));
  const boundedBytes = Number.isFinite(maxOutputBytes) ? Math.max(1024, Math.trunc(maxOutputBytes)) : Infinity;
  const messages: ContextMessage[] = [];
  const messageBytes: number[] = [];
  let headIndex = 0;
  let retainedBytes = 0;
  let truncated = false;
  let recordCount = 0;
  let yieldCount = 0;
  let cutpointSeq = afterSeq;
  let cutpointMessageId: string | undefined;

  const pushRetainedMessage = (parsed: Message) => {
    const rawBytes = Buffer.byteLength(parsed.text, 'utf8');
    if (rawBytes > boundedBytes) truncated = true;
    const { msg, bytes } = toContextMessage(parsed, boundedBytes);
    messages.push(msg);
    messageBytes.push(bytes);
    retainedBytes += bytes;
    while (retainedBytes > boundedBytes && messages.length - headIndex > 1) {
      retainedBytes -= messageBytes[headIndex] ?? 0;
      headIndex += 1;
      truncated = true;
    }
    // Periodically compact the front ring buffer so discarded slots can be GC'd during huge streams.
    if (headIndex >= 256 && headIndex * 2 >= messages.length) {
      messages.splice(0, headIndex);
      messageBytes.splice(0, headIndex);
      headIndex = 0;
    }
    cutpointSeq = parsed.seq;
    cutpointMessageId = parsed.id;
  };

  const finalizeMessages = () => (headIndex > 0 ? messages.slice(headIndex) : messages);

  const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
  if (db) {
    const stmt = db.prepare(
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
         AND json_extract(body, '$.seq') > ?
         AND json_extract(body, '$.seq') <= ?
       ORDER BY json_extract(body, '$.seq') ASC
       LIMIT ?`,
    );
    let cursorSeq = afterSeq;
    while (true) {
      if (signal?.aborted) {
        return {
          messages: finalizeMessages(),
          recordCount,
          yieldCount,
          cutpointMessageId,
          cutpointSeq,
          retainedBytes,
          truncated,
          aborted: true,
        };
      }
      const rows = stmt.all(botId, sessionId, cursorSeq, maxSeq, safeChunk) as Array<{
        body?: string;
      }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        if (signal?.aborted) {
          return {
            messages: finalizeMessages(),
            recordCount,
            yieldCount,
            cutpointMessageId,
            cutpointSeq,
            retainedBytes,
            truncated,
            aborted: true,
          };
        }
        if (typeof row.body !== 'string') continue;
        let parsed: Message;
        try {
          parsed = JSON.parse(row.body) as Message;
        } catch {
          continue;
        }
        if (typeof parsed.seq !== 'number' || typeof parsed.id !== 'string') continue;
        cursorSeq = parsed.seq;
        recordCount += 1;
        if (parsed.role === 'user' || parsed.role === 'assistant') {
          if (parsed.kind !== 'compaction') {
            pushRetainedMessage(parsed);
          }
        }
        if (recordCount % safeYieldEvery === 0) {
          yieldCount += 1;
          await yieldFn();
        }
      }
      if (rows.length < safeChunk) break;
    }
    return {
      messages: finalizeMessages(),
      recordCount,
      yieldCount,
      cutpointMessageId,
      cutpointSeq,
      retainedBytes,
      truncated,
      aborted: false,
    };
  }

  // Fallback for in-memory test stores without a raw SQLite handle: still streams in slices and yields every 256 rows.
  const all = (
    fallbackMessages
      ? fallbackMessages()
      : store
          .list<Message>(STORE_TABLES.messages)
          .filter((m) => m.botId === botId && m.sessionId === sessionId)
          .sort((a, b) => a.seq - b.seq)
  ).filter((m) => m.seq > afterSeq && m.seq <= maxSeq);

  for (let i = 0; i < all.length; i += 1) {
    if (signal?.aborted) {
      return {
        messages: finalizeMessages(),
        recordCount,
        yieldCount,
        cutpointMessageId,
        cutpointSeq,
        retainedBytes,
        truncated,
        aborted: true,
      };
    }
    const parsed = all[i]!;
    recordCount += 1;
    if ((parsed.role === 'user' || parsed.role === 'assistant') && parsed.kind !== 'compaction') {
      pushRetainedMessage(parsed);
    }
    if (recordCount % safeYieldEvery === 0) {
      yieldCount += 1;
      await yieldFn();
    }
  }
  return {
    messages: finalizeMessages(),
    recordCount,
    yieldCount,
    cutpointMessageId,
    cutpointSeq,
    retainedBytes,
    truncated,
    aborted: false,
  };
}

export interface StreamJsonlHistoryOptions<T = Record<string, unknown>> {
  filePath: string;
  startByteOffset?: number;
  yieldEvery?: number;
  yieldFn?: YieldFn;
  signal?: AbortSignal;
  onRecord: (record: T, meta: { lineIndex: number; byteOffset: number; nextByteOffset: number }) => boolean | void;
}

export interface StreamJsonlHistoryResult {
  readonly recordCount: number;
  readonly yieldCount: number;
  readonly cutpointByteOffset: number;
  readonly truncatedReset?: boolean;
  readonly aborted: boolean;
}

/**
 * Streams a UTF-8 JSONL history file line by line starting at `startByteOffset`,
 * tracking exact byte offsets (advancing only on confirmed newlines or complete valid
 * JSON records at EOF, and resetting to 0 if the file was truncated below `startByteOffset`)
 * and yielding to the event loop every `yieldEvery` (default 256) records.
 */
export async function streamJsonlHistoryRecords<T = Record<string, unknown>>(
  options: StreamJsonlHistoryOptions<T>,
): Promise<StreamJsonlHistoryResult> {
  const {
    filePath,
    startByteOffset = 0,
    yieldEvery = STREAMING_HISTORY_YIELD_INTERVAL,
    yieldFn = defaultYieldToEventLoop,
    signal,
    onRecord,
  } = options;

  let safeStart = Math.max(0, Math.trunc(startByteOffset));
  let truncatedReset = false;
  try {
    const fileSize = statSync(filePath).size;
    if (fileSize < safeStart) {
      safeStart = 0;
      truncatedReset = true;
    }
  } catch {
    // Let createReadStream surface missing/unreadable file errors normally.
  }

  const safeYieldEvery = Math.max(1, Math.trunc(yieldEvery));
  let currentOffset = safeStart;
  let recordCount = 0;
  let yieldCount = 0;
  let aborted = false;

  const stream = createReadStream(filePath, { start: safeStart, highWaterMark: 64 * 1024 });
  let leftover = Buffer.alloc(0);

  const processParsedRecord = async (parsed: T, lineByteStart: number, lineByteLength: number): Promise<boolean> => {
    recordCount += 1;
    const keepGoing = onRecord(parsed, {
      lineIndex: recordCount - 1,
      byteOffset: lineByteStart,
      nextByteOffset: lineByteStart + lineByteLength,
    });
    if (keepGoing === false) {
      return false;
    }
    if (recordCount % safeYieldEvery === 0) {
      yieldCount += 1;
      await yieldFn();
    }
    return true;
  };

  const processNewlineTerminatedLine = async (
    lineBuf: Buffer,
    lineByteStart: number,
    lineByteLength: number,
  ): Promise<boolean> => {
    const trimmed = lineBuf.toString('utf8').trim();
    if (!trimmed) return true;
    let parsed: T;
    try {
      parsed = JSON.parse(trimmed) as T;
    } catch {
      return true;
    }
    return processParsedRecord(parsed, lineByteStart, lineByteLength);
  };

  try {
    for await (const rawChunk of stream) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const combined = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
      let start = 0;
      let nlIdx = combined.indexOf(0x0a, start);
      while (nlIdx !== -1) {
        const lineByteLen = nlIdx - start + 1;
        const lineBuf = combined.subarray(start, nlIdx);
        const lineStartOffset = currentOffset;
        currentOffset += lineByteLen;
        const cont = await processNewlineTerminatedLine(lineBuf, lineStartOffset, lineByteLen);
        if (!cont || signal?.aborted) {
          aborted = Boolean(signal?.aborted);
          stream.destroy();
          return {
            recordCount,
            yieldCount,
            cutpointByteOffset: currentOffset,
            ...(truncatedReset ? { truncatedReset: true } : {}),
            aborted,
          };
        }
        start = nlIdx + 1;
        nlIdx = combined.indexOf(0x0a, start);
      }
      leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }

    // For an unterminated trailing EOF buffer without '\n', only advance `currentOffset`
    // if it parses as a complete valid JSON record; keep offset before partial writes so
    // the next incremental read resumes cleanly once the writer flushes.
    if (!aborted && leftover.length > 0) {
      const trimmed = leftover.toString('utf8').trim();
      if (trimmed) {
        let parsed: T | undefined;
        let isValid = false;
        try {
          parsed = JSON.parse(trimmed) as T;
          isValid = true;
        } catch {
          isValid = false;
        }
        if (isValid) {
          const lineStartOffset = currentOffset;
          const lineByteLen = leftover.length;
          currentOffset += lineByteLen;
          await processParsedRecord(parsed as T, lineStartOffset, lineByteLen);
        }
      }
    }
  } finally {
    if (!stream.destroyed) stream.destroy();
  }

  return {
    recordCount,
    yieldCount,
    cutpointByteOffset: currentOffset,
    ...(truncatedReset ? { truncatedReset: true } : {}),
    aborted,
  };
}

/**
 * Formats a concise, secret-redacted digest of post-cutpoint tail messages appended onto
 * an already-prepared background pre-compaction summary so nothing before the cutpoint
 * needs to be re-read or re-summarized.
 */
export function buildPostCutpointTailDigest(
  tailMessages: readonly ContextMessage[],
  maxChars = MAX_STREAMED_TAIL_DIGEST_CHARS,
): string {
  if (tailMessages.length === 0 || maxChars <= 0) return '';
  const lines: string[] = [];
  let used = 0;
  for (const msg of tailMessages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const clean = redactInlineSecrets(renderMentionDisplayText(msg.text).replace(/\s+/gu, ' ').trim(), '[REDACTED]');
    if (!clean) continue;
    const clipped = clean.length > 480 ? `${clean.slice(0, 480)}…` : clean;
    const line = `- ${roleLabel}: ${clipped}`;
    if (used + line.length + 1 > maxChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  return `\n\n### Subsequent turns after pre-compaction cutpoint\n${lines.join('\n')}`;
}
