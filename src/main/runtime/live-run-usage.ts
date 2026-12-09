import type { Run, RunStatus, RunUsage } from '../../shared/host';
import { mergeRunUsage } from '../../shared/usage-normalize';

const LIVE_USAGE_EMIT_MIN_INTERVAL_MS = 1200;
const LIVE_USAGE_EMIT_MIN_DELTA_TOKENS = 1024;
const INTERNAL_LIVE_USAGE_TRIGGERS = new Set(['memory_review', 'memory_curation', 'follow_up']);

type LiveUsageEntry = {
  botId?: string;
  sessionId?: string;
  trigger: Run['request']['trigger'];
  principalId?: string;
  usage: RunUsage;
  byReceiptKey: Map<string, RunUsage>;
  nextFallbackSeq: number;
  accumulatedUsage: RunUsage;
  updatedAt: number;
  lastEmittedContextTokens?: number;
  lastEmittedAt: number;
};

function isEligibleLiveUsageRun(run: Run): boolean {
  if (INTERNAL_LIVE_USAGE_TRIGGERS.has(run.request.trigger)) return false;
  if (
    run.request.trigger === 'proactive' &&
    (run.request.origin?.kind === 'heartbeat_bootstrap' || run.request.origin?.kind === 'loop_capture')
  ) {
    return false;
  }
  return true;
}

function readContextTokensFromUsage(usage?: RunUsage): number | undefined {
  if (!usage) return undefined;
  for (const key of ['contextTokens', 'inputTokens', 'totalTokens'] as const) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return undefined;
}

/**
 * Tracks in-flight run usage in memory without writing high-frequency checkpoints to SQLite,
 * emitting throttled `runs:usage` scope signals whenever context token usage changes meaningfully.
 */
export function createLiveRunUsageTracker(deps: {
  getRun: (id: string) => Run | undefined;
  isTerminal: (status: RunStatus) => boolean;
  now: () => number;
  emitUsageChange: (runId: string) => void;
}) {
  const entries = new Map<string, LiveUsageEntry>();

  return {
    record(runId: string, usage: RunUsage, mode: 'step' | 'cumulative' = 'cumulative', receiptId?: string) {
      const current = deps.getRun(runId);
      if (!current || deps.isTerminal(current.status)) return;
      const prev = entries.get(runId);
      const byReceiptKey = prev ? new Map(prev.byReceiptKey) : new Map<string, RunUsage>();
      let nextFallbackSeq = prev?.nextFallbackSeq ?? 0;
      const key = mode === 'cumulative' ? receiptId || 'cumulative' : receiptId || `step:${++nextFallbackSeq}`;
      if (mode === 'step' && receiptId && byReceiptKey.has(key)) {
        return;
      }
      byReceiptKey.set(key, { ...usage });
      let accumulatedUsage: RunUsage | undefined;
      for (const entryUsage of byReceiptKey.values()) {
        accumulatedUsage = mergeRunUsage(accumulatedUsage, entryUsage);
      }
      const resolvedAccumulated = accumulatedUsage ?? { ...usage };
      const nextContextTokens = readContextTokensFromUsage(usage);
      const effectiveContextTokens = nextContextTokens ?? prev?.usage.contextTokens;
      const at = deps.now();
      const eligibleForLiveGauge = isEligibleLiveUsageRun(current) && nextContextTokens !== undefined;
      const shouldEmit =
        eligibleForLiveGauge &&
        (prev?.lastEmittedContextTokens === undefined ||
          (nextContextTokens !== prev.lastEmittedContextTokens &&
            (Math.abs(nextContextTokens - prev.lastEmittedContextTokens) >= LIVE_USAGE_EMIT_MIN_DELTA_TOKENS ||
              at - prev.lastEmittedAt >= LIVE_USAGE_EMIT_MIN_INTERVAL_MS)));
      entries.set(runId, {
        botId: current.request.executor.kind === 'bot' ? current.request.executor.id : undefined,
        sessionId: current.request.target.sessionId,
        trigger: current.request.trigger,
        principalId:
          typeof current.request.origin?.principalId === 'string' ? current.request.origin.principalId : undefined,
        usage:
          effectiveContextTokens !== undefined ? { ...usage, contextTokens: effectiveContextTokens } : { ...usage },
        byReceiptKey,
        nextFallbackSeq,
        accumulatedUsage: resolvedAccumulated,
        updatedAt: at,
        lastEmittedContextTokens: shouldEmit ? nextContextTokens : prev?.lastEmittedContextTokens,
        lastEmittedAt: shouldEmit ? at : (prev?.lastEmittedAt ?? 0),
      });
      if (shouldEmit) {
        deps.emitUsageChange(runId);
      }
    },

    snapshot(runId: string, options: { markIncomplete?: boolean } = {}): RunUsage | undefined {
      const entry = entries.get(runId);
      if (!entry) return undefined;
      return options.markIncomplete ? { ...entry.accumulatedUsage, incomplete: true } : { ...entry.accumulatedUsage };
    },

    findForBotSession(
      botId: string,
      sessionId: string,
    ): { runId: string; usage: RunUsage; principalId?: string } | undefined {
      let best: { runId: string; entry: LiveUsageEntry } | undefined;
      for (const [runId, entry] of entries) {
        const current = deps.getRun(runId);
        if (!current || deps.isTerminal(current.status)) {
          entries.delete(runId);
          continue;
        }
        if (!isEligibleLiveUsageRun(current)) continue;
        if (readContextTokensFromUsage(entry.usage) === undefined) continue;
        if (entry.botId !== botId || entry.sessionId !== sessionId) continue;
        if (!best) {
          best = { runId, entry };
          continue;
        }
        const entryIsInteractive = entry.trigger === 'bot_message';
        const bestIsInteractive = best.entry.trigger === 'bot_message';
        if (
          (entryIsInteractive && !bestIsInteractive) ||
          (entryIsInteractive === bestIsInteractive && entry.updatedAt >= best.entry.updatedAt)
        ) {
          best = { runId, entry };
        }
      }
      return best
        ? {
            runId: best.runId,
            usage: best.entry.usage,
            ...(best.entry.principalId ? { principalId: best.entry.principalId } : {}),
          }
        : undefined;
    },

    finishRun(runId: string, hasFinalUsage: boolean) {
      const hadLiveUsage = entries.delete(runId);
      if (hadLiveUsage || hasFinalUsage) {
        deps.emitUsageChange(runId);
      }
    },

    clear() {
      entries.clear();
    },
  };
}
