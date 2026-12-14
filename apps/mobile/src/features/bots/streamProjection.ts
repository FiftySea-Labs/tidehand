import { isSameMessageTriggerMeta, type MessageTriggerMeta } from '@tidehand/remote-protocol';

export interface StreamProjectedMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  seq?: number;
  runId?: string;
  kind?: string;
  compaction?: { beforeTokens?: number; afterTokens?: number; auto?: boolean };
  trigger?: MessageTriggerMeta;
  attachments?: readonly unknown[];
  uiBlocks?: readonly unknown[];
  createdAt?: number;
  streaming?: boolean;
  pending?: boolean;
  outboxStatus?: string;
  outboxError?: string;
}

function areItemsSignatureEqual(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === next) return true;
  const prevLen = prev?.length ?? 0;
  const nextLen = next?.length ?? 0;
  if (prevLen !== nextLen) return false;
  if (prevLen === 0) return true;
  for (let i = 0; i < prevLen; i++) {
    const a = prev![i];
    const b = next![i];
    if (a === b) continue;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    try {
      if (JSON.stringify(a) !== JSON.stringify(b)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isSameProjectedMessage<T extends StreamProjectedMessage>(prev: T, next: T): boolean {
  return (
    prev === next ||
    (prev.id === next.id &&
      prev.role === next.role &&
      prev.text === next.text &&
      prev.seq === next.seq &&
      prev.runId === next.runId &&
      prev.kind === next.kind &&
      prev.compaction?.beforeTokens === next.compaction?.beforeTokens &&
      prev.compaction?.afterTokens === next.compaction?.afterTokens &&
      prev.compaction?.auto === next.compaction?.auto &&
      areItemsSignatureEqual(prev.attachments, next.attachments) &&
      areItemsSignatureEqual(prev.uiBlocks, next.uiBlocks) &&
      prev.streaming === next.streaming &&
      prev.pending === next.pending &&
      prev.outboxStatus === next.outboxStatus &&
      prev.outboxError === next.outboxError &&
      isSameMessageTriggerMeta(prev.trigger, next.trigger))
  );
}

/**
 * O(1) single-row streaming message projection: when only one message row changed
 * (typically the tail streaming assistant message), preserves exact object references
 * for all untouched rows so React Native lists skip redundant re-renders.
 */
export function projectStreamMessages<T extends StreamProjectedMessage>(
  previous: readonly T[],
  incoming: readonly T[],
): T[] {
  if (previous.length === 0) return [...incoming];
  if (previous.length === incoming.length) {
    let changedIdx = -1;
    let multipleChanges = false;
    for (let i = 0; i < incoming.length; i++) {
      const prev = previous[i]!;
      const next = incoming[i]!;
      if (!isSameProjectedMessage(prev, next)) {
        if (changedIdx >= 0) {
          multipleChanges = true;
          break;
        }
        changedIdx = i;
      }
    }
    if (changedIdx === -1) return previous as T[];
    if (!multipleChanges) {
      const copy = previous.slice();
      copy[changedIdx] = incoming[changedIdx]!;
      return copy;
    }
  }

  const prevById = new Map(previous.map((row) => [row.id, row]));
  return incoming.map((next) => {
    const prev = prevById.get(next.id);
    return prev && isSameProjectedMessage(prev, next) ? prev : next;
  });
}

export interface GroupProjectedMessage {
  id: string;
  seq: number;
  text: string;
  sender: {
    kind: string;
    botId?: string;
    displayName: string;
  };
  runId?: string;
  attachments?: readonly unknown[];
  uiBlocks?: readonly unknown[];
  streaming?: boolean;
}

/**
 * Preserves exact object references for unchanged group chat messages across page
 * refreshes so `React.memo(GroupChatMessageRow)` skips redundant re-renders.
 */
export function projectGroupMessages<T extends GroupProjectedMessage>(
  previous: readonly T[],
  incoming: readonly T[],
): T[] {
  if (previous.length === 0) return [...incoming];
  const sameRow = (prev: T, next: T) =>
    prev === next ||
    (prev.id === next.id &&
      prev.seq === next.seq &&
      prev.text === next.text &&
      prev.sender.kind === next.sender.kind &&
      prev.sender.displayName === next.sender.displayName &&
      prev.sender.botId === next.sender.botId &&
      prev.runId === next.runId &&
      prev.streaming === next.streaming &&
      areItemsSignatureEqual(prev.attachments, next.attachments) &&
      areItemsSignatureEqual(prev.uiBlocks, next.uiBlocks));

  if (previous.length === incoming.length) {
    let changedIdx = -1;
    let multipleChanges = false;
    for (let i = 0; i < incoming.length; i++) {
      if (!sameRow(previous[i]!, incoming[i]!)) {
        if (changedIdx >= 0) {
          multipleChanges = true;
          break;
        }
        changedIdx = i;
      }
    }
    if (changedIdx === -1) return previous as T[];
    if (!multipleChanges) {
      const copy = previous.slice();
      copy[changedIdx] = incoming[changedIdx]!;
      return copy;
    }
  }

  const prevById = new Map(previous.map((row) => [row.id, row]));
  return incoming.map((next) => {
    const prev = prevById.get(next.id);
    return prev && sameRow(prev, next) ? prev : next;
  });
}

export interface StreamDeltaEntry {
  runId: string;
  seq: number;
  chunk: string;
}

/**
 * Buffers live streaming text deltas while a chat history page is still loading,
 * then replays only deltas with `seq > pageLastSeq` onto the fetched page.
 */
export class StreamDeltaJournal {
  private readonly entries: StreamDeltaEntry[] = [];
  private loading = false;

  beginPageLoad(): void {
    this.loading = true;
    this.entries.length = 0;
  }

  record(entry: StreamDeltaEntry): void {
    if (!this.loading) return;
    this.entries.push(entry);
  }

  replayOntoPage(runId: string, pageText: string, pageLastSeq: number): { text: string; lastSeq: number } {
    this.loading = false;
    let text = pageText;
    let lastSeq = pageLastSeq;
    const relevant = this.entries
      .filter((item) => item.runId === runId && item.seq > pageLastSeq)
      .sort((a, b) => a.seq - b.seq);
    for (const item of relevant) {
      if (item.seq <= lastSeq) continue;
      text += item.chunk;
      lastSeq = item.seq;
    }
    this.entries.length = 0;
    return { text, lastSeq };
  }
}

/**
 * Queues model selection changes requested while a BOT is actively streaming
 * so the new model applies cleanly on the next turn without interrupting output.
 */
export class PendingModelQueue<TSelection> {
  private pending?: TSelection;

  enqueue(selection: TSelection, isRunning: boolean): { appliedImmediately: boolean; selection: TSelection } {
    if (isRunning) {
      this.pending = selection;
      return { appliedImmediately: false, selection };
    }
    this.pending = undefined;
    return { appliedImmediately: true, selection };
  }

  peek(): TSelection | undefined {
    return this.pending;
  }

  consumeWhenIdle(isRunning: boolean): TSelection | undefined {
    if (isRunning || this.pending === undefined) return undefined;
    const next = this.pending;
    this.pending = undefined;
    return next;
  }
}

/**
 * Resolves the best dictation locale when set to `auto` by checking the user's
 * active keyboard language(s) against recognizer-supported locales.
 */
export function resolveAutoDictationLanguage(
  keyboardLocales: readonly string[],
  supportedLocales: readonly string[],
): string | undefined {
  if (!keyboardLocales.length || !supportedLocales.length) return undefined;
  const supportedExact = new Map(supportedLocales.map((loc) => [loc.toLowerCase(), loc]));
  const supportedBase = new Map<string, string>();
  for (const loc of supportedLocales) {
    const base = loc.toLowerCase().split(/[-_]/)[0]!;
    if (!supportedBase.has(base)) supportedBase.set(base, loc);
  }
  for (const raw of keyboardLocales) {
    const norm = raw.trim().replace('_', '-').toLowerCase();
    if (!norm || norm === 'voice') continue;
    const exact = supportedExact.get(norm);
    if (exact) return exact;
    const base = norm.split('-')[0]!;
    const fallback = supportedBase.get(base);
    if (fallback) return fallback;
  }
  return undefined;
}

/**
 * Determines whether an Android speech recognizer should automatically restart
 * after OEM early cutoff (~10s) to continue seamless dictation.
 */
export function shouldResumeAndroidDictation(params: {
  platform: 'ios' | 'android' | 'web';
  userStopped: boolean;
  hasFatalError: boolean;
  silentTooLong: boolean;
}): boolean {
  return params.platform === 'android' && !params.userStopped && !params.hasFatalError && !params.silentTooLong;
}

/**
 * One-tap send-while-dictating coordinator: waits for the final transcript before
 * sending, locks attachments during settlement, and aborts sending (preserving
 * existing draft text) if recognition errors, aborts, or times out.
 */
export async function settleAndSendDictation(params: {
  draftText: string;
  stopAndFinalize: () => Promise<{ ok: boolean; text?: string; reason?: 'error' | 'aborted' | 'timeout' }>;
  onSend: (finalText: string) => Promise<void> | void;
}): Promise<{ sent: boolean; text: string; reason?: string }> {
  const result = await params.stopAndFinalize();
  if (!result.ok) {
    return { sent: false, text: params.draftText, reason: result.reason ?? 'error' };
  }
  const merged = (result.text ?? params.draftText).trim();
  if (!merged) {
    return { sent: false, text: params.draftText, reason: 'empty' };
  }
  await params.onSend(merged);
  return { sent: true, text: merged };
}

export const ANDROID_BACKGROUND_LEASE_MAX_MS = 20_000;

/**
 * Bounded 20-second background execution lease wrapper for Android so in-flight
 * message sends and approval responses finish reliably right as the user backgrounds the app.
 */
export async function runWithBoundedBackgroundLease<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options?: {
    maxMs?: number;
    acquireNativeLease?: (durationMs: number) => Promise<() => void> | (() => void);
  },
): Promise<T> {
  const maxMs = Math.min(
    ANDROID_BACKGROUND_LEASE_MAX_MS,
    Math.max(500, options?.maxMs ?? ANDROID_BACKGROUND_LEASE_MAX_MS),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxMs);
  let releaseNative: (() => void) | undefined;
  try {
    if (options?.acquireNativeLease) {
      releaseNative = await options.acquireNativeLease(maxMs);
    }
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    releaseNative?.();
  }
}
