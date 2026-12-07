import type { Item, Store } from '../../shared/host';

export const SESSION_COMPACTION_GUARDS_TABLE = 'session_compaction_guards';

export const COMPACTION_MIN_GROWTH_TOKENS = 1_024;
export const COMPACTION_MIN_GROWTH_SHARE = 0.05;
export const COMPACTION_INEFFECTIVE_LIMIT = 2;
export const COMPACTION_FAILURE_LIMIT = 2;
export const COMPACTION_MIN_YIELD_RATIO = 0.15;

export interface CompactionGuardRecord extends Item {
  lastCompactedTokens?: number;
  ineffectiveCompactions: number;
  failedCompactions: number;
  trippedReason?: 'ineffective' | 'failed';
  updatedAt: number;
}

export function minimumCompactionGrowth(windowTokens: number): number {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return COMPACTION_MIN_GROWTH_TOKENS;
  return Math.max(COMPACTION_MIN_GROWTH_TOKENS, Math.floor(windowTokens * COMPACTION_MIN_GROWTH_SHARE));
}

export function readCompactionGuard(store: Store, sessionId: string): CompactionGuardRecord {
  return (
    store.get<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, sessionId) ?? {
      id: sessionId,
      ineffectiveCompactions: 0,
      failedCompactions: 0,
      updatedAt: 0,
    }
  );
}

/**
 * Evaluates whether automatic compaction is allowed for a session, preventing cross-turn
 * compaction storms when context reduction yields are negligible or repeated failures occur.
 */
export function evaluateAutoCompactionGuard(
  store: Store,
  sessionId: string,
  params: { usedTokens: number; windowTokens: number; threshold: number },
): { allowed: boolean; reason?: 'tripped_ineffective' | 'tripped_failed' | 'insufficient_growth' } {
  const guard = readCompactionGuard(store, sessionId);
  const reliefShare = Math.max(0.1, params.threshold - 0.1);
  const currentShare = params.windowTokens > 0 ? params.usedTokens / params.windowTokens : 0;

  // Naturally reset ineffective breaker when session usage drops clearly below the relief watermark.
  if (currentShare < reliefShare && (guard.ineffectiveCompactions > 0 || guard.trippedReason === 'ineffective')) {
    store.put<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, {
      ...guard,
      ineffectiveCompactions: 0,
      trippedReason: guard.failedCompactions >= COMPACTION_FAILURE_LIMIT ? 'failed' : undefined,
      updatedAt: Date.now(),
    });
  }

  const fresh = readCompactionGuard(store, sessionId);
  if (fresh.ineffectiveCompactions >= COMPACTION_INEFFECTIVE_LIMIT) {
    return { allowed: false, reason: 'tripped_ineffective' };
  }
  if (fresh.failedCompactions >= COMPACTION_FAILURE_LIMIT) {
    return { allowed: false, reason: 'tripped_failed' };
  }
  if (
    typeof fresh.lastCompactedTokens === 'number' &&
    params.usedTokens < fresh.lastCompactedTokens + minimumCompactionGrowth(params.windowTokens)
  ) {
    return { allowed: false, reason: 'insufficient_growth' };
  }
  return { allowed: true };
}

/**
 * Records the outcome of a completed automatic compaction, incrementing the ineffective
 * counter whenever post-compaction usage remains pressurized or reduction yield is < 15%.
 */
export function recordAutoCompactionSuccess(
  store: Store,
  sessionId: string,
  params: { beforeTokens: number; afterTokens: number; windowTokens: number; threshold: number },
): CompactionGuardRecord {
  const guard = readCompactionGuard(store, sessionId);
  const reliefShare = Math.max(0.1, params.threshold - 0.1);
  const afterShare = params.windowTokens > 0 ? params.afterTokens / params.windowTokens : 1;
  const yieldRatio = params.beforeTokens > 0 ? (params.beforeTokens - params.afterTokens) / params.beforeTokens : 0;
  const ineffective = afterShare >= reliefShare || yieldRatio < COMPACTION_MIN_YIELD_RATIO;
  const nextIneffective = ineffective ? guard.ineffectiveCompactions + 1 : 0;

  return store.put<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, {
    id: sessionId,
    lastCompactedTokens: params.afterTokens,
    ineffectiveCompactions: nextIneffective,
    failedCompactions: 0,
    ...(nextIneffective >= COMPACTION_INEFFECTIVE_LIMIT ? { trippedReason: 'ineffective' as const } : {}),
    updatedAt: Date.now(),
  });
}

/**
 * Records a failed automatic compaction attempt (persisted across restarts).
 */
export function recordAutoCompactionFailure(store: Store, sessionId: string): CompactionGuardRecord {
  const guard = readCompactionGuard(store, sessionId);
  const nextFailures = guard.failedCompactions + 1;
  return store.put<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, {
    ...guard,
    failedCompactions: nextFailures,
    ...(nextFailures >= COMPACTION_FAILURE_LIMIT ? { trippedReason: 'failed' as const } : {}),
    updatedAt: Date.now(),
  });
}

export function resetCompactionGuard(store: Store, sessionId: string): void {
  store.remove(SESSION_COMPACTION_GUARDS_TABLE, sessionId);
}

/**
 * Reconciles a persisted compaction guard against real observed turn context usage.
 * When observed usage has dropped safely below the relief watermark, clears stale
 * ineffective counters and inflated `lastCompactedTokens` watermarks from earlier estimates.
 */
export function reconcileCompactionGuardUsage(
  store: Store,
  sessionId: string,
  params: { usedTokens: number; windowTokens: number; threshold: number },
): void {
  const guard = store.get<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, sessionId);
  if (
    !guard ||
    !Number.isFinite(params.windowTokens) ||
    params.windowTokens <= 0 ||
    !Number.isFinite(params.usedTokens) ||
    params.usedTokens < 0
  ) {
    return;
  }
  const reliefShare = Math.max(0.1, params.threshold - 0.1);
  const currentShare = params.usedTokens / params.windowTokens;
  if (currentShare >= reliefShare) return;
  const needsResetIneffective = guard.ineffectiveCompactions > 0 || guard.trippedReason === 'ineffective';
  const hasStaleWatermark =
    typeof guard.lastCompactedTokens === 'number' && guard.lastCompactedTokens > params.usedTokens;
  if (!needsResetIneffective && !hasStaleWatermark) return;
  store.put<CompactionGuardRecord>(SESSION_COMPACTION_GUARDS_TABLE, {
    ...guard,
    ...(hasStaleWatermark ? { lastCompactedTokens: Math.round(params.usedTokens) } : {}),
    ineffectiveCompactions: 0,
    trippedReason: guard.failedCompactions >= COMPACTION_FAILURE_LIMIT ? 'failed' : undefined,
    updatedAt: Date.now(),
  });
}
