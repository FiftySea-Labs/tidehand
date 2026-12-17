import type { MobileUsageQuotasRequest, MobileUsageQuotasResult } from '../bots/controlAndInsightsStore';

export const MOBILE_QUOTA_AUTO_REFRESH_MIN_GAP_MS = 60_000;
export const MOBILE_QUOTA_FOREGROUND_REFRESH_MS = 5 * 60_000;

export type MobileQuotaLoadMode = 'cache' | 'ifStale' | 'force';

export interface MobileQuotaStateSnapshot {
  quotas: MobileUsageQuotasResult | null;
  refreshing: boolean;
  errorText: string | null;
}

export interface MobileQuotaControllerOptions {
  fetchQuotas: (request: MobileUsageQuotasRequest) => Promise<MobileUsageQuotasResult | null>;
  formatError: (err: unknown) => string;
  onChange: (snapshot: MobileQuotaStateSnapshot) => void;
  now?: () => number;
  autoRefreshMinGapMs?: number;
  foregroundRefreshMs?: number;
}

/**
 * Pure state machine managing mobile Account Quotas loading, two-phase cache -> ifStale
 * auto-refresh, reconnect recovery, foreground resume throttling, and in-flight protection.
 */
export function createMobileQuotaController(options: MobileQuotaControllerOptions) {
  const now = options.now ?? (() => Date.now());
  const autoRefreshMinGapMs = options.autoRefreshMinGapMs ?? MOBILE_QUOTA_AUTO_REFRESH_MIN_GAP_MS;
  const foregroundRefreshMs = options.foregroundRefreshMs ?? MOBILE_QUOTA_FOREGROUND_REFRESH_MS;

  let seq = 0;
  let activeProbeInFlight = false;
  let hasLoaded = false;
  let lastAutoRefreshAt = 0;
  let lastScope: 'owner' | 'member' | null = null;
  let state: MobileQuotaStateSnapshot = {
    quotas: null,
    refreshing: false,
    errorText: null,
  };

  function emit(patch: Partial<MobileQuotaStateSnapshot>) {
    state = { ...state, ...patch };
    options.onChange(state);
  }

  function reset(): void {
    seq += 1;
    activeProbeInFlight = false;
    hasLoaded = false;
    lastAutoRefreshAt = 0;
    lastScope = null;
    emit({ quotas: null, refreshing: false, errorText: null });
  }

  function onOffline(): void {
    seq += 1;
    activeProbeInFlight = false;
    if (state.refreshing) {
      emit({ refreshing: false });
    }
  }

  async function load(mode: MobileQuotaLoadMode): Promise<void> {
    // Passive cache reads must never preempt an already in-flight active probe.
    if (mode === 'cache' && activeProbeInFlight) return;

    const mySeq = ++seq;
    const isActiveProbe = mode === 'force' || mode === 'ifStale';
    if (isActiveProbe) {
      activeProbeInFlight = true;
      lastAutoRefreshAt = now();
      emit({
        refreshing: true,
        ...(mode === 'force' ? { errorText: null } : {}),
      });
    }

    let followUpStale = false;
    try {
      const request: MobileUsageQuotasRequest =
        mode === 'force'
          ? { forceRefresh: true }
          : mode === 'ifStale'
            ? { refreshIfStale: true }
            : { forceRefresh: false };
      const qt = await options.fetchQuotas(request);
      if (seq !== mySeq) return;
      hasLoaded = true;
      lastScope = qt?.scope ?? null;
      emit({ quotas: qt, errorText: null });

      if (mode === 'cache' && qt?.scope === 'owner') {
        const needsRefresh = qt.connections.some(
          (c) => c.reportsQuota !== false && (c.stale || (c.windows.length === 0 && (c.balances?.length ?? 0) === 0)),
        );
        if (!needsRefresh) {
          // All cached quotas are already fresh; avoid immediate re-probing on brief iOS Control Center / Face ID resume.
          lastAutoRefreshAt = now();
        } else if (now() - lastAutoRefreshAt >= autoRefreshMinGapMs) {
          followUpStale = true;
        }
      }
    } catch (err) {
      if (seq !== mySeq) return;
      if (mode === 'force') {
        emit({ errorText: options.formatError(err) });
      }
    } finally {
      if (seq === mySeq) {
        activeProbeInFlight = false;
        if (state.refreshing) {
          emit({ refreshing: false });
        }
      }
    }

    if (followUpStale && seq === mySeq) {
      await load('ifStale');
    }
  }

  function onReconnect(): Promise<void> {
    lastAutoRefreshAt = 0;
    return load('cache');
  }

  function onForegroundResume(): Promise<void> | undefined {
    if (lastScope === 'member') return undefined;
    if (now() - lastAutoRefreshAt < foregroundRefreshMs) return undefined;
    return load('ifStale');
  }

  return {
    getState: () => state,
    hasLoaded: () => hasLoaded,
    isActiveProbeInFlight: () => activeProbeInFlight,
    reset,
    onOffline,
    onReconnect,
    onForegroundResume,
    load,
  };
}

export type MobileQuotaController = ReturnType<typeof createMobileQuotaController>;
