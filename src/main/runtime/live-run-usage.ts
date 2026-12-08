import type { Run, RunStatus, RunUsage } from '../../shared/host';

const LIVE_USAGE_EMIT_MIN_INTERVAL_MS = 1200;
const LIVE_USAGE_EMIT_MIN_DELTA_TOKENS = 1024;

type LiveUsageEntry = {
  botId?: string;
  sessionId?: string;
  usage: RunUsage;
  lastEmittedContextTokens?: number;
  lastEmittedAt: number;
};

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
  emitUsageChange: () => void;
}) {
  const entries = new Map<string, LiveUsageEntry>();

  return {
    record(runId: string, usage: RunUsage) {
      const current = deps.getRun(runId);
      if (!current || deps.isTerminal(current.status)) return;
      const nextContextTokens = readContextTokensFromUsage(usage);
      const prev = entries.get(runId);
      const at = deps.now();
      const shouldEmit =
        nextContextTokens !== undefined &&
        (prev?.lastEmittedContextTokens === undefined ||
          (nextContextTokens !== prev.lastEmittedContextTokens &&
            (Math.abs(nextContextTokens - prev.lastEmittedContextTokens) >= LIVE_USAGE_EMIT_MIN_DELTA_TOKENS ||
              at - prev.lastEmittedAt >= LIVE_USAGE_EMIT_MIN_INTERVAL_MS)));
      entries.set(runId, {
        botId: current.request.executor.kind === 'bot' ? current.request.executor.id : undefined,
        sessionId: current.request.target.sessionId,
        usage,
        lastEmittedContextTokens: shouldEmit ? nextContextTokens : prev?.lastEmittedContextTokens,
        lastEmittedAt: shouldEmit ? at : (prev?.lastEmittedAt ?? 0),
      });
      if (shouldEmit) {
        deps.emitUsageChange();
      }
    },

    findForBotSession(botId: string, sessionId: string): { runId: string; usage: RunUsage } | undefined {
      for (const [runId, entry] of entries) {
        if (entry.botId === botId && entry.sessionId === sessionId) {
          const current = deps.getRun(runId);
          if (current && !deps.isTerminal(current.status)) {
            return { runId, usage: entry.usage };
          }
        }
      }
      return undefined;
    },

    finishRun(runId: string, hasFinalUsage: boolean) {
      const hadLiveUsage = entries.delete(runId);
      if (hadLiveUsage || hasFinalUsage) {
        deps.emitUsageChange();
      }
    },

    clear() {
      entries.clear();
    },
  };
}
