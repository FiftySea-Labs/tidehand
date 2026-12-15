import { EXTENDED_CONTEXT_SOFT_CAP } from '../../shared/context';
import type { RunUsage } from '../../shared/host';

export const CACHE_EXPIRY_COMPACTION_MIN_TTL_MS = 60 * 60_000;
export const CACHE_EXPIRY_FIRE_AT_TTL_SHARE = 0.9;
export const CACHE_EXPIRY_LATE_LIMIT_MS = 60_000;
export const CACHE_EXPIRY_MIN_TOKENS_CAP = EXTENDED_CONTEXT_SOFT_CAP;
export const CACHE_EXPIRY_MIN_WINDOW_SHARE = 0.65;

export interface CacheExpiryCompactionOptions {
  enabled: () => boolean;
  isSessionBusy: (sessionId: string) => boolean;
  getSessionBudget: (botId: string, sessionId: string) => { usedTokens: number; windowTokens: number } | undefined;
  getBotSessionIds?: (botId: string) => Iterable<string>;
  onCompact: (botId: string, sessionId: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface ArmedExpiryTimer {
  botId: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Resolves the verified upstream prompt cache TTL from real response usage metrics.
 * Only reports 1h (`3_600_000` ms) when the upstream explicitly reports 1h cache write tokens
 * without falling back to 5m writes.
 */
export function resolveObservedCacheTtlMs(usage: RunUsage | undefined): number | null {
  if (!usage) return null;
  const written1h = typeof usage.cacheWrite1hTokens === 'number' ? usage.cacheWrite1hTokens : 0;
  const written5m = typeof usage.cacheWrite5mTokens === 'number' ? usage.cacheWrite5mTokens : 0;
  if (written5m > 0 && written1h <= 0) return 5 * 60_000;
  if (written1h > 0) return CACHE_EXPIRY_COMPACTION_MIN_TTL_MS;
  return null;
}

/**
 * Computes the minimum context usage threshold for triggering pre-expiry compaction,
 * scaling cleanly up to the default soft cap (`min(500_000, floor(window * 0.65))`).
 */
export function cacheExpiryMinTokens(windowTokens: number): number {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return CACHE_EXPIRY_MIN_TOKENS_CAP;
  return Math.min(CACHE_EXPIRY_MIN_TOKENS_CAP, Math.floor(windowTokens * CACHE_EXPIRY_MIN_WINDOW_SHARE));
}

/**
 * Schedules proactive compaction at 90% of a verified 1-hour prompt cache TTL (54 minutes)
 * while the cache is still warm (0.1x read pricing), aborting cleanly if a new turn starts
 * or if host sleep delayed timer firing past `CACHE_EXPIRY_LATE_LIMIT_MS`.
 */
export class CacheExpiryCompactionScheduler {
  readonly #options: CacheExpiryCompactionOptions;
  readonly #observedTtlMs = new Map<string, number>();
  readonly #sessionBot = new Map<string, string>();
  readonly #sessionSelectionKey = new Map<string, string>();
  readonly #armed = new Map<string, ArmedExpiryTimer>();
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;

  constructor(options: CacheExpiryCompactionOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  observeUsage(sessionId: string, usage: RunUsage | undefined, botId?: string, selectionKey?: string): void {
    if (botId) {
      this.#sessionBot.set(sessionId, botId);
    }
    if (selectionKey !== undefined) {
      const prevSelectionKey = this.#sessionSelectionKey.get(sessionId);
      if (prevSelectionKey !== undefined && prevSelectionKey !== selectionKey) {
        this.#observedTtlMs.delete(sessionId);
        this.#disarm(sessionId);
      }
      this.#sessionSelectionKey.set(sessionId, selectionKey);
    }
    const ttlMs = resolveObservedCacheTtlMs(usage);
    if (ttlMs === null) return;
    if (ttlMs >= CACHE_EXPIRY_COMPACTION_MIN_TTL_MS) {
      this.#observedTtlMs.set(sessionId, ttlMs);
    } else {
      this.#observedTtlMs.delete(sessionId);
      this.#disarm(sessionId);
    }
  }

  observedTtlMs(sessionId: string): number | null {
    return this.#observedTtlMs.get(sessionId) ?? null;
  }

  beginTurn(sessionId: string): void {
    this.#disarm(sessionId);
  }

  sessionIdle(botId: string, sessionId: string): void {
    this.#disarm(sessionId);
    this.#sessionBot.set(sessionId, botId);
    if (!this.#options.enabled()) return;
    const ttlMs = this.#observedTtlMs.get(sessionId) ?? null;
    if (ttlMs === null || ttlMs < CACHE_EXPIRY_COMPACTION_MIN_TTL_MS) return;
    const delayMs = Math.round(ttlMs * CACHE_EXPIRY_FIRE_AT_TTL_SHARE);
    const dueAt = this.#now() + delayMs;
    const timer = this.#setTimer(() => this.#fire(botId, sessionId, dueAt), delayMs);
    timer.unref?.();
    this.#armed.set(sessionId, { botId, timer });
  }

  cancel(sessionId: string): void {
    this.#disarm(sessionId);
    this.#observedTtlMs.delete(sessionId);
    this.#sessionBot.delete(sessionId);
    this.#sessionSelectionKey.delete(sessionId);
  }

  forgetBot(botId: string): void {
    const sessionIds = new Set<string>();
    for (const [sessionId, entry] of this.#armed) {
      if (entry.botId === botId) sessionIds.add(sessionId);
    }
    for (const [sessionId, mappedBotId] of this.#sessionBot) {
      if (mappedBotId === botId) sessionIds.add(sessionId);
    }
    if (this.#options.getBotSessionIds) {
      for (const sessionId of this.#options.getBotSessionIds(botId)) {
        sessionIds.add(sessionId);
      }
    }
    for (const sessionId of sessionIds) {
      this.cancel(sessionId);
    }
  }

  dispose(): void {
    for (const entry of this.#armed.values()) {
      this.#clearTimer(entry.timer);
    }
    this.#armed.clear();
    this.#observedTtlMs.clear();
    this.#sessionBot.clear();
    this.#sessionSelectionKey.clear();
  }

  #disarm(sessionId: string): void {
    const entry = this.#armed.get(sessionId);
    if (!entry) return;
    this.#clearTimer(entry.timer);
    this.#armed.delete(sessionId);
  }

  #fire(botId: string, sessionId: string, dueAt: number): void {
    this.#armed.delete(sessionId);
    if (!this.#options.enabled()) return;
    if (this.#now() - dueAt > CACHE_EXPIRY_LATE_LIMIT_MS) return;
    if (this.#options.isSessionBusy(sessionId)) return;
    const budget = this.#options.getSessionBudget(botId, sessionId);
    if (!budget) return;
    const minTokens = cacheExpiryMinTokens(budget.windowTokens);
    if (budget.usedTokens < minTokens) return;
    this.#options.onCompact(botId, sessionId);
  }
}
