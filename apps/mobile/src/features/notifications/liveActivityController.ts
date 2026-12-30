import { useSyncExternalStore } from 'react';
import {
  addLiveActivityDismissListener,
  endNativeLiveActivity,
  getLiveActivitySupportInfo,
  hasActiveNativeLiveActivity,
  openLiveActivityPromotionSettings,
  startOrUpdateNativeLiveActivity,
  type LiveActivityDismissEvent,
  type LiveActivityPayload,
  type LiveActivityStatus,
  type LiveActivitySupportInfo,
} from '../../../modules/tidehand-live-activity';
import { tMobile } from '../../i18n';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';
import { isRunStatusActive } from '../../stores/remoteStores';
import {
  computeLiveActivitySnapshot,
  isDisconnectedForLiveActivity,
  sanitizeLiveActivityText,
  type LiveActivityBotInput,
  type LiveActivityFlowInput,
  type LiveActivityInputSnapshot,
  type LiveActivitySnapshot,
} from './liveActivityPresentation';

export {
  computeLiveActivitySnapshot,
  isDisconnectedForLiveActivity,
  sanitizeLiveActivityText,
  type LiveActivityBotInput,
  type LiveActivityFlowInput,
  type LiveActivityInputSnapshot,
  type LiveActivitySnapshot,
};

export const LIVE_ACTIVITY_ENABLED_STORAGE_KEY = 'tidehand.mobile.liveActivity.enabled.v1';
export const LIVE_ACTIVITY_TERMINAL_HOLD_MS = 20_000;
const FIRST_PRESET_WAIT_MS = 150;
export const LIVE_ACTIVITY_RUNNING_THROTTLE_MS = 1_500;
/**
 * Periodic renewal interval for quiet long-running online tasks so Android's
 * system-enforced 3-minute `setTimeoutAfter` window stays fresh while connected,
 * while frozen/disconnected background processes auto-expire cleanly in `system_server`.
 */
export const LIVE_ACTIVITY_HEARTBEAT_MS = 90_000;

// ---------------------------------------------------------------------------
// Preference store (MMKV-backed, default enabled, pure-Node testable)
// ---------------------------------------------------------------------------

let prefsStorageGetter: (() => MobileKeyValueStorage | null) | null = null;
let liveActivityEnabled = true;
let liveActivityHydrated = false;
const prefListeners = new Set<() => void>();

function notifyPrefListeners(): void {
  for (const fn of prefListeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function bindLiveActivityPrefsStorage(getter: (() => MobileKeyValueStorage | null) | null): void {
  prefsStorageGetter = getter;
  const syncVal = getter?.()?.getItemSync(LIVE_ACTIVITY_ENABLED_STORAGE_KEY);
  if (syncVal === '0' || syncVal === '1') {
    const next = syncVal === '1';
    liveActivityHydrated = true;
    if (next !== liveActivityEnabled) {
      liveActivityEnabled = next;
      notifyPrefListeners();
    }
  }
}

export function getLiveActivityEnabled(): boolean {
  return liveActivityEnabled;
}

export function setLiveActivityEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  if (liveActivityEnabled === next) return;
  liveActivityEnabled = next;
  notifyPrefListeners();
  const storage = prefsStorageGetter?.();
  if (storage) {
    void Promise.resolve(storage.setItem(LIVE_ACTIVITY_ENABLED_STORAGE_KEY, next ? '1' : '0')).catch(() => {});
  }
}

export async function hydrateLiveActivityPreference(): Promise<void> {
  if (liveActivityHydrated) return;
  liveActivityHydrated = true;
  const storage = prefsStorageGetter?.();
  if (!storage) return;
  try {
    const raw = await Promise.resolve(storage.getItem(LIVE_ACTIVITY_ENABLED_STORAGE_KEY));
    if (raw === '0' || raw === '1') {
      const next = raw === '1';
      if (next !== liveActivityEnabled) {
        liveActivityEnabled = next;
        notifyPrefListeners();
      }
    }
  } catch {
    // Ignore storage read errors outside native runtime.
  }
}

export function subscribeLiveActivityEnabled(listener: () => void): () => void {
  prefListeners.add(listener);
  return () => {
    prefListeners.delete(listener);
  };
}

export function useLiveActivityEnabled(): boolean {
  return useSyncExternalStore(subscribeLiveActivityEnabled, getLiveActivityEnabled, getLiveActivityEnabled);
}

/** Test-only reset helper. */
export function resetLiveActivityPreferenceForTests(): void {
  liveActivityEnabled = true;
  liveActivityHydrated = false;
  prefsStorageGetter = null;
  notifyPrefListeners();
}

// ---------------------------------------------------------------------------
// Controller Runtime (Deduplication, Manual Dismiss Suppression, 20s Auto-End)
// ---------------------------------------------------------------------------

export interface LiveActivityNativeAdapter {
  getSupportInfo: () => LiveActivitySupportInfo;
  hasActiveNotification?: () => boolean;
  startOrUpdate: (payload: LiveActivityPayload) => Promise<boolean>;
  end: (payload?: Partial<LiveActivityPayload> & { immediate?: boolean }) => Promise<boolean>;
  openPromotionSettings: () => boolean;
  addDismissListener: (listener: (event: LiveActivityDismissEvent) => void) => { remove: () => void };
}

export const defaultLiveActivityNativeAdapter: LiveActivityNativeAdapter = {
  getSupportInfo: getLiveActivitySupportInfo,
  hasActiveNotification: hasActiveNativeLiveActivity,
  startOrUpdate: startOrUpdateNativeLiveActivity,
  end: endNativeLiveActivity,
  openPromotionSettings: openLiveActivityPromotionSettings,
  addDismissListener: addLiveActivityDismissListener,
};

export interface LiveActivityControllerOptions {
  adapter?: LiveActivityNativeAdapter;
  isEnabled?: () => boolean;
  now?: () => number;
  terminalHoldMs?: number;
  heartbeatIntervalMs?: number;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface LiveActivityController {
  reconcile: (input: LiveActivityInputSnapshot) => void;
  onForeground: () => void;
  flushPendingStart: () => void;
  setEnabled: (enabled: boolean) => void;
  handleNativeDismissed: (cycleId: string) => void;
  getState: () => {
    activeCycleId: string | null;
    dismissedCycleId: string | null;
    lastStatus: LiveActivityStatus | 'idle';
  };
  dispose: () => void;
}

function serializePayloadKey(payload: LiveActivityPayload): string {
  return JSON.stringify([
    payload.cycleId,
    payload.status,
    payload.phase,
    payload.phaseLabel,
    payload.entityKind,
    payload.entityName,
    payload.avatarKind,
    payload.avatarTone,
    payload.avatarGlyph,
    payload.avatarFileName ?? '',
    payload.detail,
    payload.progressMode,
    payload.runningCount,
    payload.attentionCount,
    payload.stepCompleted,
    payload.stepTotal,
    payload.deepLink,
    payload.startedAtEpochSec,
    Boolean(payload.isStale),
  ]);
}

function hasRecentFailure(
  input: LiveActivityInputSnapshot,
  cycleRunIds: ReadonlySet<string>,
  baselineFailedRunIds: ReadonlySet<string>,
): boolean {
  for (const runId of cycleRunIds) {
    const run = input.activeRuns[runId];
    if (run && (run.status === 'failed' || run.status === 'interrupted')) {
      return true;
    }
  }
  if (input.failedRunBySession) {
    for (const failed of Object.values(input.failedRunBySession)) {
      if (failed?.runId && !failed.errorDismissed && !baselineFailedRunIds.has(failed.runId)) {
        return true;
      }
    }
  }
  return false;
}

export function createLiveActivityController(options: LiveActivityControllerOptions = {}): LiveActivityController {
  const adapter = options.adapter ?? defaultLiveActivityNativeAdapter;
  const now = options.now ?? Date.now;
  const terminalHoldMs = options.terminalHoldMs ?? LIVE_ACTIVITY_TERMINAL_HOLD_MS;
  const heartbeatIntervalMs = Math.max(0, options.heartbeatIntervalMs ?? LIVE_ACTIVITY_HEARTBEAT_MS);
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((handle) => clearTimeout(handle));

  let enabled = options.isEnabled ? options.isEnabled() : getLiveActivityEnabled();
  let cycleSeq = 0;
  let activeCycleId: string | null = null;
  let cycleStartedAtMs: number | null = null;
  let dismissedCycleId: string | null = null;
  let lastActivePayload: LiveActivityPayload | null = null;
  let lastFlowStepTotal = 0;
  let lastSentKey: string | null = null;
  let pendingStartTimer: ReturnType<typeof setTimeout> | null = null;
  let deliverySequence = 0;
  let retryOnForeground = false;
  let lastSentAtMs = -Infinity;
  let lastStatus: LiveActivityStatus | 'idle' = 'idle';
  let orphanSweepDone = false;
  let terminalTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  const cycleRunIds = new Set<string>();
  const baselineFailedRunIds = new Set<string>();

  const clearTerminalTimer = () => {
    if (terminalTimer !== null) {
      cancelTimer(terminalTimer);
      terminalTimer = null;
    }
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer !== null) {
      cancelTimer(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  function clearPendingStart(): void {
    if (pendingStartTimer !== null) cancelTimer(pendingStartTimer);
    pendingStartTimer = null;
  }

  function deliver(payload: LiveActivityPayload): void {
    const sequence = ++deliverySequence;
    retryOnForeground = false;
    const acknowledge = (accepted: boolean) => {
      if (deliverySequence === sequence && activeCycleId === payload.cycleId) {
        retryOnForeground = !accepted;
      }
    };
    void adapter.startOrUpdate(payload).then(acknowledge, () => acknowledge(false));
  }

  const scheduleHeartbeatIfNeeded = () => {
    clearHeartbeatTimer();
    if (
      heartbeatIntervalMs <= 0 ||
      !enabled ||
      lastStatus !== 'running' ||
      !activeCycleId ||
      dismissedCycleId === activeCycleId ||
      !lastActivePayload
    ) {
      return;
    }
    const elapsed = Math.max(0, now() - lastSentAtMs);
    const delay = Math.max(1, heartbeatIntervalMs - elapsed);
    const targetCycleId = activeCycleId;
    heartbeatTimer = scheduleTimer(() => {
      heartbeatTimer = null;
      if (
        !enabled ||
        lastStatus !== 'running' ||
        activeCycleId !== targetCycleId ||
        dismissedCycleId === targetCycleId ||
        !lastActivePayload
      ) {
        return;
      }
      const tickNow = now();
      if (tickNow - lastSentAtMs >= heartbeatIntervalMs) {
        lastSentAtMs = tickNow;
        deliver(lastActivePayload);
      }
      scheduleHeartbeatIfNeeded();
    }, delay);
  };

  const dismissSub = adapter.addDismissListener((event) => {
    if (event?.cycleId) {
      handleNativeDismissed(event.cycleId);
    }
  });

  function handleNativeDismissed(cycleId: string): void {
    if (!cycleId || activeCycleId !== cycleId) return;
    dismissedCycleId = cycleId;
    clearPendingStart();
    clearTerminalTimer();
    clearHeartbeatTimer();
  }

  function resetToIdle(endNativeImmediate: boolean): void {
    clearPendingStart();
    clearTerminalTimer();
    clearHeartbeatTimer();
    const shouldEndNative = endNativeImmediate && (activeCycleId !== null || lastStatus !== 'idle');
    activeCycleId = null;
    cycleStartedAtMs = null;
    lastActivePayload = null;
    lastFlowStepTotal = 0;
    lastSentKey = null;
    lastSentAtMs = -Infinity;
    lastStatus = 'idle';
    cycleRunIds.clear();
    baselineFailedRunIds.clear();
    if (shouldEndNative) {
      void adapter.end({ immediate: true }).catch(() => {});
    }
  }

  function sweepOrphanOnceIfNeeded(): void {
    if (orphanSweepDone) return;
    orphanSweepDone = true;
    void adapter.end({ immediate: true }).catch(() => {});
  }

  function onForeground(): void {
    // Reconcile against fresh stores before retrying, including opt-out and dismissal checks.
    if (retryOnForeground && (lastStatus === 'running' || lastStatus === 'attention')) {
      retryOnForeground = false;
      lastSentKey = null;
    }
    if (activeCycleId !== null || lastStatus !== 'idle') return;
    orphanSweepDone = true;
    if (typeof adapter.hasActiveNotification === 'function') {
      if (!adapter.hasActiveNotification()) return;
    }
    void adapter.end({ immediate: true }).catch(() => {});
  }

  function setEnabled(next: boolean): void {
    const normalized = Boolean(next);
    if (enabled === normalized) return;
    enabled = normalized;
    if (!enabled) {
      resetToIdle(true);
    }
  }

  function flushPendingStart(): void {
    if (pendingStartTimer === null) return;
    clearPendingStart();
    if (enabled && lastActivePayload && lastStatus === 'running' && dismissedCycleId !== activeCycleId) {
      publish(lastActivePayload, now());
    }
  }

  function publish(payload: LiveActivityPayload, currentNow: number): void {
    const nextKey = serializePayloadKey(payload);
    const needsHeartbeatRefresh =
      payload.status === 'running' && heartbeatIntervalMs > 0 && currentNow - lastSentAtMs >= heartbeatIntervalMs;
    if (nextKey === lastSentKey && !needsHeartbeatRefresh) {
      if (payload.status === 'running' && heartbeatTimer === null) scheduleHeartbeatIfNeeded();
      return;
    }
    lastSentKey = nextKey;
    lastSentAtMs = currentNow;
    deliver(payload);
    scheduleHeartbeatIfNeeded();
  }

  function reconcile(input: LiveActivityInputSnapshot): void {
    if (!enabled) {
      if (activeCycleId !== null || lastStatus !== 'idle') {
        orphanSweepDone = true;
        resetToIdle(true);
      } else {
        sweepOrphanOnceIfNeeded();
      }
      return;
    }

    // Never emit a misleading 20s "Completed" summary when the host disconnects or is unpaired.
    if (isDisconnectedForLiveActivity(input.connectionState, input.subscriptionMode)) {
      if (activeCycleId !== null || lastStatus !== 'idle') {
        orphanSweepDone = true;
        resetToIdle(true);
      } else {
        sweepOrphanOnceIfNeeded();
      }
      return;
    }

    const currentNow = input.nowMs ?? now();
    const fallbackStartedAtMs =
      activeCycleId && lastStatus !== 'completed' && lastStatus !== 'failed' && cycleStartedAtMs !== null
        ? cycleStartedAtMs
        : currentNow;
    const computed = computeLiveActivitySnapshot({ ...input, nowMs: currentNow, fallbackStartedAtMs });

    if (computed !== null) {
      orphanSweepDone = true;
      clearTerminalTimer();

      // Start a brand-new cycle when transitioning from idle or from a terminal hold.
      if (!activeCycleId || lastStatus === 'completed' || lastStatus === 'failed') {
        cycleSeq += 1;
        activeCycleId = `cycle-${currentNow}-${cycleSeq}`;
        cycleStartedAtMs = currentNow;
        // A new run cycle clears prior-cycle manual-dismiss suppression.
        dismissedCycleId = null;
        lastFlowStepTotal = 0;
        lastSentKey = null;
        lastSentAtMs = -Infinity;
        cycleRunIds.clear();
        baselineFailedRunIds.clear();
        if (input.failedRunBySession) {
          for (const failed of Object.values(input.failedRunBySession)) {
            if (failed?.runId) baselineFailedRunIds.add(failed.runId);
          }
        }
      }

      for (const [runId, run] of Object.entries(input.activeRuns)) {
        if (isRunStatusActive(run.status)) {
          cycleRunIds.add(runId);
        }
      }

      const { avatarPending, ...snapshot } = computed;
      const payload: LiveActivityPayload = {
        ...snapshot,
        cycleId: activeCycleId,
      };
      if (payload.entityKind === 'flow' && payload.progressMode === 'determinate' && payload.stepTotal > 0) {
        lastFlowStepTotal = payload.stepTotal;
      }
      lastActivePayload = payload;
      lastStatus = payload.status;

      // Respect manual swipe-dismiss for the active cycle without re-posting.
      if (dismissedCycleId === activeCycleId) {
        clearHeartbeatTimer();
        return;
      }

      // A single deadline avoids back-to-back placeholder and image archives at cold start.
      if (avatarPending && lastSentKey === null && payload.status === 'running') {
        if (pendingStartTimer === null) {
          const timer = scheduleTimer(() => {
            if (pendingStartTimer === timer) flushPendingStart();
          }, FIRST_PRESET_WAIT_MS);
          pendingStartTimer = timer;
        }
        return;
      }
      clearPendingStart();
      publish(payload, currentNow);
      return;
    }

    if (pendingStartTimer !== null) {
      resetToIdle(true);
      return;
    }

    // Cold-start orphan sweep: clear any leftover Live Activity / Android notification from a killed process.
    if (!orphanSweepDone && !activeCycleId && lastStatus === 'idle') {
      sweepOrphanOnceIfNeeded();
      return;
    }

    // Idle input: if we had an active cycle, transition to a 20s terminal summary then auto-end.
    if (activeCycleId && lastActivePayload && lastStatus !== 'completed' && lastStatus !== 'failed') {
      clearHeartbeatTimer();
      const wasDismissed = dismissedCycleId === activeCycleId;
      const failed = hasRecentFailure(input, cycleRunIds, baselineFailedRunIds);
      const lang = input.language;
      const terminalStatus: LiveActivityStatus = failed ? 'failed' : 'completed';

      if (wasDismissed) {
        resetToIdle(false);
        return;
      }

      const resolvedFlowTotal =
        lastActivePayload.entityKind === 'flow'
          ? Math.max(
              lastActivePayload.progressMode === 'determinate' ? lastActivePayload.stepTotal : 0,
              lastFlowStepTotal,
            )
          : 0;
      const isDeterminateFlow = resolvedFlowTotal > 0;
      const completedDetail = isDeterminateFlow
        ? tMobile(lang, 'mobile.settings.liveActivityTerminalCompletedFlow', { total: resolvedFlowTotal })
        : tMobile(lang, 'mobile.settings.liveActivityTerminalCompleted');

      const terminalPayload: LiveActivityPayload = {
        ...lastActivePayload,
        status: terminalStatus,
        phase: terminalStatus,
        phaseLabel: failed
          ? tMobile(lang, 'mobile.settings.liveActivityPhaseFailed')
          : tMobile(lang, 'mobile.settings.liveActivityPhaseCompleted'),
        detail: failed ? tMobile(lang, 'mobile.settings.liveActivityTerminalFailed') : completedDetail,
        progressMode: 'none',
        runningCount: 0,
        attentionCount: 0,
        stepCompleted: isDeterminateFlow ? resolvedFlowTotal : 0,
        stepTotal: isDeterminateFlow ? resolvedFlowTotal : 0,
        isStale: false,
        publicBody: failed
          ? tMobile(lang, 'mobile.settings.liveActivityPublicFailedBody')
          : tMobile(lang, 'mobile.settings.liveActivityPublicCompletedBody'),
        shortCriticalText: failed
          ? tMobile(lang, 'mobile.settings.liveActivityChipFailed')
          : tMobile(lang, 'mobile.settings.liveActivityChipCompleted'),
      };

      lastStatus = terminalStatus;
      lastSentKey = serializePayloadKey(terminalPayload);
      lastSentAtMs = currentNow;
      void adapter.end({ ...terminalPayload, immediate: false }).catch(() => {});

      const finishingCycleId = activeCycleId;
      clearTerminalTimer();
      terminalTimer = scheduleTimer(() => {
        terminalTimer = null;
        if (activeCycleId === finishingCycleId && (lastStatus === 'completed' || lastStatus === 'failed')) {
          resetToIdle(true);
        }
      }, terminalHoldMs);
    }
  }

  function dispose(): void {
    clearPendingStart();
    dismissSub.remove();
    clearTerminalTimer();
    clearHeartbeatTimer();
  }

  return {
    reconcile,
    onForeground,
    flushPendingStart,
    setEnabled,
    handleNativeDismissed,
    getState: () => ({
      activeCycleId,
      dismissedCycleId,
      lastStatus,
    }),
    dispose,
  };
}

export interface LiveActivitySyncSchedulerOptions {
  throttleMs?: number;
  now?: () => number;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onFlush: () => void;
}

export interface LiveActivitySyncScheduler {
  /** Triggers a reconcile immediately (for attention, terminal, disconnect, or preference transitions). */
  flushNow: () => void;
  /** Coalesces high-frequency routine `running` stream updates with a leading + trailing throttle. */
  scheduleRunning: () => void;
  dispose: () => void;
}

/**
 * Leading + trailing throttle helper for `LiveActivitySyncBridge` so rapid streaming
 * token ticks coalesce into at most one reconcile per `throttleMs` (1500ms) while
 * keeping attention, terminal, and disconnect transitions zero-latency.
 */
export function createLiveActivitySyncScheduler(options: LiveActivitySyncSchedulerOptions): LiveActivitySyncScheduler {
  const throttleMs = Math.max(0, options.throttleMs ?? LIVE_ACTIVITY_RUNNING_THROTTLE_MS);
  const now = options.now ?? Date.now;
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((handle) => clearTimeout(handle));

  let lastFlushedAt = -Infinity;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearPending = () => {
    if (pendingTimer !== null) {
      cancelTimer(pendingTimer);
      pendingTimer = null;
    }
  };

  const flushNow = () => {
    if (disposed) return;
    clearPending();
    lastFlushedAt = now();
    options.onFlush();
  };

  const scheduleRunning = () => {
    if (disposed) return;
    if (throttleMs === 0) {
      flushNow();
      return;
    }
    const elapsed = now() - lastFlushedAt;
    if (elapsed >= throttleMs) {
      flushNow();
      return;
    }
    if (pendingTimer !== null) {
      return;
    }
    const remaining = Math.max(1, throttleMs - elapsed);
    pendingTimer = scheduleTimer(() => {
      pendingTimer = null;
      if (disposed) return;
      lastFlushedAt = now();
      options.onFlush();
    }, remaining);
  };

  return {
    flushNow,
    scheduleRunning,
    dispose() {
      disposed = true;
      clearPending();
    },
  };
}
