import type { Data, Runs, Store } from '../../../shared/host';
import type { SubagentNotificationTier } from '../../../shared/subagents';
import { digest } from '../common';

export const WAKEUP_COALESCE_DEBOUNCE_MS = 2_000;
export const WAKEUP_COALESCE_MAX_WAIT_MS = 6_000;
export const TYPING_SIGNAL_TTL_MS = 4_000;
export const TYPING_DEFER_POLL_MS = 1_500;

export interface PendingWakeupEntry {
  readonly taskId: string;
  readonly childRunId: string;
  readonly targetBotId: string;
  readonly targetBotName: string;
  readonly requestSummary: string;
  readonly status: string;
  readonly outcomeBody: string;
  readonly artifactNote?: string;
  readonly deliveryCheckNote?: string;
  readonly createdAt: number;
  readonly wakeupDepth: number;
  readonly parentOrigin?: Data;
  readonly batchId?: string;
}

interface SessionCoalesceBucket {
  readonly parentBotId: string;
  readonly parentSessionId: string;
  readonly firstEnqueuedAt: number;
  readonly entries: Map<string, PendingWakeupEntry>;
  retryCount: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Classifies subagent/delegation events into L0 (silent), L1 (desktop ambient),
 * or L2 (active interrupt eligible for push/IM/Live Activity attention).
 */
export function resolveSubagentNotificationTier(params: {
  readonly kind: 'rework' | 'progress' | 'waiting_approval' | 'waiting_input' | 'batch_settled' | 'single_settled';
  readonly hasActiveSiblings?: boolean;
}): SubagentNotificationTier {
  if (params.kind === 'rework') return 'L0_silent';
  if (params.kind === 'progress') return 'L1_ambient';
  if (params.kind === 'waiting_approval' || params.kind === 'waiting_input') return 'L2_interrupt';
  if (params.kind === 'single_settled' && params.hasActiveSiblings) return 'L1_ambient';
  return 'L2_interrupt';
}

export interface AsyncWakeupCoalescerDeps {
  readonly store: Store;
  readonly runs: Runs;
  readonly isSessionActive: (botId: string, sessionId: string) => boolean;
  readonly onWakeupDispatched: (taskIds: readonly string[], wakeupRunId: string) => void;
  readonly countActiveSiblings: (
    botId: string,
    sessionId: string,
    excludeTaskIds: ReadonlySet<string>,
    batchId?: string,
  ) => number;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly now?: () => number;
}

/**
 * Coalesces rapid sibling async subagent/delegation completions per `(parentBotId, parentSessionId)`
 * over a short debounce window (default 2s, capped at 6s) and defers delivery while the user is
 * actively typing in that session so background completions never steal keyboard focus or spam
 * redundant parent wakeups and mobile/IM pushes.
 */
export class AsyncWakeupCoalescer {
  private readonly buckets = new Map<string, SessionCoalesceBucket>();
  private readonly typingDeadlines = new Map<string, number>();
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: AsyncWakeupCoalescerDeps) {
    this.debounceMs = Math.max(0, deps.debounceMs ?? WAKEUP_COALESCE_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(this.debounceMs, deps.maxWaitMs ?? WAKEUP_COALESCE_MAX_WAIT_MS);
    this.now = deps.now ?? (() => Date.now());
  }

  private sessionKey(botId: string, sessionId: string): string {
    return `${botId}:${sessionId}`;
  }

  /**
   * Records a lightweight, in-memory typing heartbeat for `(botId, sessionId)` with a 4s TTL.
   */
  recordTypingSignal(botId: string, sessionId: string, active = true): void {
    const key = this.sessionKey(botId, sessionId);
    if (!active) {
      this.typingDeadlines.delete(key);
      // If completions were waiting on typing, flush promptly once typing stops.
      const bucket = this.buckets.get(key);
      if (bucket && bucket.entries.size > 0) {
        this.scheduleFlush(key, bucket, Math.min(200, this.debounceMs));
      }
      return;
    }
    this.typingDeadlines.set(key, this.now() + TYPING_SIGNAL_TTL_MS);
  }

  isTypingActive(botId: string, sessionId: string): boolean {
    const key = this.sessionKey(botId, sessionId);
    const deadline = this.typingDeadlines.get(key);
    if (!deadline) return false;
    if (this.now() >= deadline) {
      this.typingDeadlines.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Enqueues a completed async task for coalesced parent session wakeup.
   * When `debounceMs === 0` (e.g. synchronous test mode), flushes immediately unless typing is active.
   */
  enqueue(parentBotId: string, parentSessionId: string, entry: PendingWakeupEntry): void {
    const key = this.sessionKey(parentBotId, parentSessionId);
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        parentBotId,
        parentSessionId,
        firstEnqueuedAt: now,
        entries: new Map(),
        retryCount: 0,
      };
      this.buckets.set(key, bucket);
    }
    bucket.entries.set(entry.taskId, entry);

    const typingActive = this.isTypingActive(parentBotId, parentSessionId);
    const activeBatchSiblings = entry.batchId
      ? this.deps.countActiveSiblings(parentBotId, parentSessionId, new Set(bucket.entries.keys()), entry.batchId)
      : 0;
    // Flush immediately when the user is not typing and no active sibling in the same batch remains
    // (zero latency for standalone tasks or the final task of a batch), while coalescing rapid
    // multi-subagent batch finishes over the debounce window.
    if (!typingActive && (this.debounceMs === 0 || activeBatchSiblings === 0)) {
      this.flushNow(key);
      return;
    }

    const elapsed = now - bucket.firstEnqueuedAt;
    const remainingCap = Math.max(0, this.maxWaitMs - elapsed);
    const delay = Math.min(this.debounceMs, remainingCap);
    this.scheduleFlush(key, bucket, delay);
  }

  private scheduleFlush(key: string, bucket: SessionCoalesceBucket, delayMs: number): void {
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(
      () => {
        bucket.timer = undefined;
        this.flushNow(key);
      },
      Math.max(0, delayMs),
    );
    bucket.timer.unref?.();
  }

  flushNow(key: string): string | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.entries.size === 0) {
      this.buckets.delete(key);
      return undefined;
    }
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }

    const { parentBotId, parentSessionId } = bucket;
    if (!this.deps.isSessionActive(parentBotId, parentSessionId)) {
      this.buckets.delete(key);
      return undefined;
    }

    // Never steal keyboard focus while user is actively typing, unless max wait + 10s safety cap exceeded.
    const typingActive = this.isTypingActive(parentBotId, parentSessionId);
    const hardDeadlinePassed = this.now() - bucket.firstEnqueuedAt >= this.maxWaitMs + 10_000;
    if (typingActive && !hardDeadlinePassed) {
      this.scheduleFlush(key, bucket, TYPING_DEFER_POLL_MS);
      return undefined;
    }

    const items = [...bucket.entries.values()].sort((a, b) => a.createdAt - b.createdAt);
    const taskIds = items.map((item) => item.taskId);
    const excluded = new Set(taskIds);
    const remainingSiblings = this.deps.countActiveSiblings(parentBotId, parentSessionId, excluded);
    const notificationTier = resolveSubagentNotificationTier({
      kind: items.length > 1 ? 'batch_settled' : 'single_settled',
      hasActiveSiblings: remainingSiblings > 0,
    });

    const instruction = buildCoalescedWakeupInstruction(items, remainingSiblings);
    const first = items[0]!;
    const maxWakeupDepth = Math.max(...items.map((item) => item.wakeupDepth));
    const requestId =
      items.length === 1
        ? `delegation-wakeup:${first.taskId}:${first.childRunId}`
        : `delegation-wakeup-batch:${digest(taskIds).slice(0, 20)}`;

    try {
      const wakeupRun = this.deps.runs.start({
        requestId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: parentBotId },
        target: { sessionId: parentSessionId },
        input: { instruction },
        origin: {
          ...(first.parentOrigin ?? {}),
          delegationWakeup: true,
          delegationWakeupDepth: maxWakeupDepth + 1,
          parentTaskCreatedAt: first.createdAt,
          taskId: first.taskId,
          ...(items.length > 1 ? { coalescedTaskIds: taskIds } : {}),
          childRunId: first.childRunId,
          targetBotId: first.targetBotId,
          targetBotName: items.length === 1 ? first.targetBotName : `${items.length} background tasks`,
          notificationTier,
        },
      });
      this.buckets.delete(key);
      this.deps.onWakeupDispatched(taskIds, wakeupRun.id);
      return wakeupRun.id;
    } catch {
      // Preserve the bucket across transient start failures (up to 3 retries) so completions are never silently lost.
      bucket.retryCount += 1;
      if (bucket.retryCount < 3) {
        this.scheduleFlush(key, bucket, TYPING_DEFER_POLL_MS);
      } else {
        this.buckets.delete(key);
      }
      return undefined;
    }
  }

  /**
   * Flushes all pending buckets immediately (useful on graceful shutdown or in tests).
   */
  flushAll(): void {
    for (const key of [...this.buckets.keys()]) {
      this.flushNow(key);
    }
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
    this.typingDeadlines.clear();
  }
}

function buildCoalescedWakeupInstruction(items: readonly PendingWakeupEntry[], remainingSiblings: number): string {
  const siblingNote =
    remainingSiblings > 0
      ? `\nNote: ${remainingSiblings} other background task(s) are still running in this conversation; summarize what is ready now without inventing pending results.`
      : '';

  if (items.length === 1) {
    const item = items[0]!;
    return (
      `Background task "${item.requestSummary}" delegated to ${item.targetBotName} has finished (status: ${item.status}).\n\n` +
      `Result:\n${item.outcomeBody}${item.deliveryCheckNote ?? ''}${item.artifactNote ?? ''}${siblingNote}\n\n` +
      'Synthesize this result concisely for the user in this conversation: lead with items requiring user decision, action, or attention (one line each), followed by at most 3 brief points on what is new or produced. Omit routine checks that found nothing and unchanged "all OK" boilerplate unless the user explicitly requested a full format.'
    );
  }

  const sections = items.map(
    (item, idx) =>
      `### ${idx + 1}. ${item.targetBotName} — "${item.requestSummary}" (status: ${item.status})\n${item.outcomeBody}${item.deliveryCheckNote ?? ''}${item.artifactNote ?? ''}`,
  );
  return (
    `${items.length} background tasks in this conversation finished together:\n\n` +
    `${sections.join('\n\n')}${siblingNote}\n\n` +
    'Synthesize these completed results into a single, concise pyramid-style update for the user: lead with any items requiring user decision, approval, or attention, followed by a crisp unified summary of deliverables and findings. Never repeat raw process logs.'
  );
}
