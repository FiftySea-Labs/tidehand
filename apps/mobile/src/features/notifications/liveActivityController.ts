import { useSyncExternalStore } from 'react';
import type { ConnectionState, UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import {
  addLiveActivityDismissListener,
  endNativeLiveActivity,
  getLiveActivitySupportInfo,
  openLiveActivityPromotionSettings,
  startOrUpdateNativeLiveActivity,
  type LiveActivityDismissEvent,
  type LiveActivityPayload,
  type LiveActivityStatus,
  type LiveActivitySupportInfo,
} from '../../../modules/tidehand-live-activity';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileActiveRunStream, MobileBotSummary, MobileFailedRunSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { isRunStatusActive, type RemoteCrossHostAttentionItem, type RemoteRunTarget } from '../../stores/remoteStores';

export const LIVE_ACTIVITY_ENABLED_STORAGE_KEY = 'tidehand.mobile.liveActivity.enabled.v1';
export const LIVE_ACTIVITY_TERMINAL_HOLD_MS = 20_000;
export const LIVE_ACTIVITY_RUNNING_THROTTLE_MS = 250;
const MAX_ENTITY_NAME_CHARS = 48;
const MAX_DETAIL_CHARS = 80;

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
// Pure Snapshot Computation
// ---------------------------------------------------------------------------

export interface LiveActivityInputSnapshot {
  activeRuns: Record<string, MobileActiveRunStream>;
  runTargets: Record<string, RemoteRunTarget>;
  failedRunBySession?: Record<string, MobileFailedRunSummary>;
  bots: readonly Pick<MobileBotSummary, 'id' | 'name'>[];
  flows: readonly Pick<MobileFlowSummary, 'id' | 'name'>[];
  groupChats: readonly Pick<MobileGroupChat, 'id' | 'name'>[];
  attentions: readonly MobileAttentionItem[];
  allPendingAttentions: readonly RemoteCrossHostAttentionItem[];
  unifiedInbox: UnifiedInboxSnapshot | null;
  activeHostId: string | null;
  connectionState?: ConnectionState;
  language: MobileLanguage;
  nowMs?: number;
  fallbackStartedAtMs?: number;
}

export function isDisconnectedForLiveActivity(connectionState?: ConnectionState): boolean {
  if (!connectionState) return false;
  return (
    connectionState.kind === 'unpaired' ||
    connectionState.kind === 'host_offline' ||
    connectionState.kind === 'network_offline' ||
    connectionState.kind === 'revoked'
  );
}

export type LiveActivitySnapshot = Omit<LiveActivityPayload, 'cycleId'>;

export function sanitizeLiveActivityText(raw: string | undefined | null, maxChars: number): string {
  if (!raw) return '';
  // Strip control characters and collapse whitespace into single spaces.
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function buildHostDeepLink(hostId: string | null, subPath: string): string {
  const cleanSub = subPath.replace(/^\/+/, '');
  const trimmedHost = hostId?.trim();
  if (trimmedHost) {
    return `tidehand://host/${encodeURIComponent(trimmedHost)}/${cleanSub}`;
  }
  return `tidehand://${cleanSub}`;
}

function resolveRunEntityName(
  target: RemoteRunTarget | undefined,
  bots: readonly Pick<MobileBotSummary, 'id' | 'name'>[],
  flows: readonly Pick<MobileFlowSummary, 'id' | 'name'>[],
  groupChats: readonly Pick<MobileGroupChat, 'id' | 'name'>[],
): string {
  if (!target) return 'TideHand';
  if (target.kind === 'bot') {
    return bots.find((b) => b.id === target.botId)?.name || 'BOT';
  }
  if (target.kind === 'flow') {
    return flows.find((f) => f.id === target.flowId)?.name || 'Flow';
  }
  return groupChats.find((g) => g.id === target.groupChatId)?.name || 'Group Chat';
}

function resolveRunDeepLink(target: RemoteRunTarget | undefined, hostId: string | null): string {
  if (!target) return 'tidehand://inbox';
  if (target.kind === 'bot') {
    if (target.sessionId) {
      return buildHostDeepLink(
        hostId,
        `bots/${encodeURIComponent(target.botId)}/sessions/${encodeURIComponent(target.sessionId)}`,
      );
    }
    return buildHostDeepLink(hostId, `bots/${encodeURIComponent(target.botId)}`);
  }
  if (target.kind === 'flow') {
    return buildHostDeepLink(hostId, `flows/${encodeURIComponent(target.flowId)}`);
  }
  if (target.groupSessionId) {
    return buildHostDeepLink(
      hostId,
      `groups/${encodeURIComponent(target.groupChatId)}/${encodeURIComponent(target.groupSessionId)}`,
    );
  }
  return buildHostDeepLink(hostId, `groups/${encodeURIComponent(target.groupChatId)}`);
}

function extractStepProgress(stream: MobileActiveRunStream): {
  stepCompleted: number;
  stepTotal: number;
  detail: string;
} {
  const steps = Array.isArray(stream.steps) ? stream.steps : [];
  let stepCompleted = 0;
  let activeStepLabel = '';
  for (const step of steps) {
    if (step.status === 'succeeded' || step.status === 'completed' || step.status === 'skipped') {
      stepCompleted += 1;
    } else if (step.status === 'running' || step.status === 'waiting' || step.status === 'in_progress') {
      activeStepLabel = step.summary || step.title || step.name || '';
    }
  }
  if (!activeStepLabel && stream.stepNotes && stream.stepNotes.length > 0) {
    const lastNote = stream.stepNotes[stream.stepNotes.length - 1];
    activeStepLabel = lastNote?.text || '';
  }
  if (!activeStepLabel && steps.length > 0) {
    const lastStep = steps[steps.length - 1];
    activeStepLabel = lastStep?.summary || lastStep?.title || lastStep?.name || '';
  }
  return {
    stepCompleted,
    stepTotal: steps.length,
    detail: activeStepLabel,
  };
}

/**
 * Computes a deterministic, privacy-safe `LiveActivitySnapshot` from current run
 * streams and pending attentions.
 *
 * Security invariants:
 * - Never emits lock-screen L1 approval action buttons; tapping always deep-links
 *   into TideHand for unlocked in-app review.
 * - Sanitizes and truncates text fields and supplies generic `publicTitle` / `publicBody`
 *   for Android `VISIBILITY_PRIVATE` lock-screen fallback.
 */
export function computeLiveActivitySnapshot(input: LiveActivityInputSnapshot): LiveActivitySnapshot | null {
  const nowMs = input.nowMs ?? Date.now();
  const lang = input.language;

  // 1. Collect active runs sorted deterministically by start time (earliest primary run first).
  const activeRunEntries: Array<{
    runId: string;
    stream: MobileActiveRunStream;
    target: RemoteRunTarget | undefined;
  }> = [];

  for (const [runId, stream] of Object.entries(input.activeRuns)) {
    if (!isRunStatusActive(stream.status)) continue;
    activeRunEntries.push({
      runId,
      stream,
      target: input.runTargets[runId],
    });
  }

  activeRunEntries.sort((a, b) => {
    const aStart = a.stream.startedAt ?? Number.MAX_SAFE_INTEGER;
    const bStart = b.stream.startedAt ?? Number.MAX_SAFE_INTEGER;
    if (aStart !== bStart) return aStart - bStart;
    return a.runId.localeCompare(b.runId);
  });

  // 2. Count pending actionable attention items (approvals, inputs, handoffs, pairing).
  const pendingFromAll = input.allPendingAttentions.filter((a) => a.status === 'pending');
  const pendingFromActive = input.attentions.filter((a) => a.status === 'pending');
  const pendingList = pendingFromAll.length > 0 ? pendingFromAll : pendingFromActive;
  const inboxActionable = input.unifiedInbox?.counts?.actionable ?? 0;
  const waitingRunCount = activeRunEntries.filter(
    (entry) => entry.stream.status === 'waiting_approval' || entry.stream.status === 'waiting_input',
  ).length;
  const attentionCount = Math.max(pendingList.length, inboxActionable, waitingRunCount);
  const runningCount = activeRunEntries.length;

  if (runningCount === 0 && attentionCount === 0) {
    return null;
  }

  const publicTitle = 'TideHand';

  // 3. Attention takes visual priority so pending decisions are surfaced immediately.
  if (attentionCount > 0) {
    const primaryAtt = pendingList[0];
    const waitingRun = activeRunEntries.find(
      (entry) => entry.stream.status === 'waiting_approval' || entry.stream.status === 'waiting_input',
    );
    const primaryAttDetails = primaryAtt?.details;
    const primaryAttTitle =
      (typeof primaryAttDetails?.entityName === 'string' && primaryAttDetails.entityName) ||
      (typeof primaryAttDetails?.botName === 'string' && primaryAttDetails.botName) ||
      (typeof primaryAttDetails?.flowName === 'string' && primaryAttDetails.flowName) ||
      (typeof primaryAttDetails?.title === 'string' && primaryAttDetails.title) ||
      (typeof primaryAttDetails?.summary === 'string' && primaryAttDetails.summary) ||
      (primaryAtt?.runId
        ? resolveRunEntityName(input.runTargets[primaryAtt.runId], input.bots, input.flows, input.groupChats)
        : '');
    const rawEntity =
      primaryAttTitle ||
      (waitingRun ? resolveRunEntityName(waitingRun.target, input.bots, input.flows, input.groupChats) : '') ||
      'TideHand';
    const entityName = sanitizeLiveActivityText(rawEntity, MAX_ENTITY_NAME_CHARS) || 'TideHand';
    const rawDetail =
      attentionCount > 1
        ? tMobile(lang, 'mobile.settings.liveActivityAttentionMulti', { count: attentionCount })
        : tMobile(lang, 'mobile.settings.liveActivityAttentionSingle', { entity: entityName });
    const detail = sanitizeLiveActivityText(rawDetail, MAX_DETAIL_CHARS);

    const attHostId =
      primaryAtt && 'hostId' in primaryAtt && typeof primaryAtt.hostId === 'string'
        ? primaryAtt.hostId
        : input.activeHostId;
    const deepLink = primaryAtt?.id
      ? buildHostDeepLink(attHostId, `attention/${encodeURIComponent(primaryAtt.id)}`)
      : waitingRun
        ? resolveRunDeepLink(waitingRun.target, input.activeHostId)
        : 'tidehand://inbox';

    const startedMs = waitingRun?.stream.startedAt ?? primaryAtt?.createdAt ?? input.fallbackStartedAtMs ?? nowMs;
    const stepProgress = waitingRun
      ? extractStepProgress(waitingRun.stream)
      : { stepCompleted: 0, stepTotal: 0, detail: '' };

    return {
      status: 'attention',
      entityName,
      detail,
      runningCount,
      attentionCount,
      stepCompleted: stepProgress.stepCompleted,
      stepTotal: stepProgress.stepTotal,
      deepLink,
      startedAtEpochSec: Math.floor(startedMs / 1000),
      isStale: false,
      publicTitle,
      publicBody: tMobile(lang, 'mobile.settings.liveActivityPublicAttentionBody'),
      shortCriticalText:
        attentionCount > 1
          ? tMobile(lang, 'mobile.settings.liveActivityChipAttentionMulti', { count: attentionCount })
          : tMobile(lang, 'mobile.settings.liveActivityChipAttentionSingle'),
    };
  }

  // 4. Active running state.
  const primary = activeRunEntries[0]!;
  const entityName =
    sanitizeLiveActivityText(
      resolveRunEntityName(primary.target, input.bots, input.flows, input.groupChats),
      MAX_ENTITY_NAME_CHARS,
    ) || 'TideHand';
  const progress = extractStepProgress(primary.stream);
  const fallbackDetail =
    progress.stepTotal > 0
      ? tMobile(lang, 'mobile.settings.liveActivityRunningStep', {
          current: Math.min(progress.stepCompleted + 1, progress.stepTotal),
          total: progress.stepTotal,
        })
      : tMobile(lang, 'mobile.settings.liveActivityRunningDefault');
  const detail = sanitizeLiveActivityText(progress.detail || fallbackDetail, MAX_DETAIL_CHARS);
  const startedMs = primary.stream.startedAt ?? input.fallbackStartedAtMs ?? nowMs;

  return {
    status: 'running',
    entityName,
    detail,
    runningCount,
    attentionCount: 0,
    stepCompleted: progress.stepCompleted,
    stepTotal: progress.stepTotal,
    deepLink: resolveRunDeepLink(primary.target, input.activeHostId),
    startedAtEpochSec: Math.floor(startedMs / 1000),
    isStale: false,
    publicTitle,
    publicBody: tMobile(lang, 'mobile.settings.liveActivityPublicRunningBody'),
    shortCriticalText:
      progress.stepTotal > 0
        ? `${Math.min(progress.stepCompleted, progress.stepTotal)}/${progress.stepTotal}`
        : tMobile(lang, 'mobile.settings.liveActivityChipRunning'),
  };
}

// ---------------------------------------------------------------------------
// Controller Runtime (Deduplication, Manual Dismiss Suppression, 20s Auto-End)
// ---------------------------------------------------------------------------

export interface LiveActivityNativeAdapter {
  getSupportInfo: () => LiveActivitySupportInfo;
  startOrUpdate: (payload: LiveActivityPayload) => Promise<boolean>;
  end: (payload?: Partial<LiveActivityPayload> & { immediate?: boolean }) => Promise<boolean>;
  openPromotionSettings: () => boolean;
  addDismissListener: (listener: (event: LiveActivityDismissEvent) => void) => { remove: () => void };
}

export const defaultLiveActivityNativeAdapter: LiveActivityNativeAdapter = {
  getSupportInfo: getLiveActivitySupportInfo,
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
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface LiveActivityController {
  reconcile: (input: LiveActivityInputSnapshot) => void;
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
    payload.entityName,
    payload.detail,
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
      if (failed?.runId && !baselineFailedRunIds.has(failed.runId)) {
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
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((handle) => clearTimeout(handle));

  let enabled = options.isEnabled ? options.isEnabled() : getLiveActivityEnabled();
  let cycleSeq = 0;
  let activeCycleId: string | null = null;
  let cycleStartedAtMs: number | null = null;
  let dismissedCycleId: string | null = null;
  let lastActivePayload: LiveActivityPayload | null = null;
  let lastSentKey: string | null = null;
  let lastStatus: LiveActivityStatus | 'idle' = 'idle';
  let orphanSweepDone = false;
  let terminalTimer: ReturnType<typeof setTimeout> | null = null;
  const cycleRunIds = new Set<string>();
  const baselineFailedRunIds = new Set<string>();

  const clearTerminalTimer = () => {
    if (terminalTimer !== null) {
      cancelTimer(terminalTimer);
      terminalTimer = null;
    }
  };

  const dismissSub = adapter.addDismissListener((event) => {
    if (event?.cycleId) {
      handleNativeDismissed(event.cycleId);
    }
  });

  function handleNativeDismissed(cycleId: string): void {
    if (!cycleId) return;
    dismissedCycleId = cycleId;
    if (activeCycleId === cycleId) {
      clearTerminalTimer();
    }
  }

  function resetToIdle(endNativeImmediate: boolean): void {
    clearTerminalTimer();
    const shouldEndNative = endNativeImmediate && (activeCycleId !== null || lastStatus !== 'idle');
    activeCycleId = null;
    cycleStartedAtMs = null;
    lastActivePayload = null;
    lastSentKey = null;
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

  function setEnabled(next: boolean): void {
    const normalized = Boolean(next);
    if (enabled === normalized) return;
    enabled = normalized;
    if (!enabled) {
      resetToIdle(true);
    }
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
    if (isDisconnectedForLiveActivity(input.connectionState)) {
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
        lastSentKey = null;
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

      const payload: LiveActivityPayload = {
        ...computed,
        cycleId: activeCycleId,
      };
      lastActivePayload = payload;
      lastStatus = payload.status;

      // Respect manual swipe-dismiss for the active cycle without re-posting.
      if (dismissedCycleId === activeCycleId) {
        return;
      }

      const nextKey = serializePayloadKey(payload);
      if (nextKey === lastSentKey) {
        return;
      }
      lastSentKey = nextKey;
      void adapter.startOrUpdate(payload).catch(() => {});
      return;
    }

    // Cold-start orphan sweep: clear any leftover Live Activity / Android notification from a killed process.
    if (!orphanSweepDone && !activeCycleId && lastStatus === 'idle') {
      sweepOrphanOnceIfNeeded();
      return;
    }

    // Idle input: if we had an active cycle, transition to a 20s terminal summary then auto-end.
    if (activeCycleId && lastActivePayload && lastStatus !== 'completed' && lastStatus !== 'failed') {
      const wasDismissed = dismissedCycleId === activeCycleId;
      const failed = hasRecentFailure(input, cycleRunIds, baselineFailedRunIds);
      const lang = input.language;
      const terminalStatus: LiveActivityStatus = failed ? 'failed' : 'completed';

      if (wasDismissed) {
        resetToIdle(false);
        return;
      }

      const terminalPayload: LiveActivityPayload = {
        ...lastActivePayload,
        status: terminalStatus,
        detail: failed
          ? tMobile(lang, 'mobile.settings.liveActivityTerminalFailed')
          : tMobile(lang, 'mobile.settings.liveActivityTerminalCompleted'),
        runningCount: 0,
        attentionCount: 0,
        stepCompleted: lastActivePayload.stepTotal > 0 ? lastActivePayload.stepTotal : lastActivePayload.stepCompleted,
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
    dismissSub.remove();
    clearTerminalTimer();
  }

  return {
    reconcile,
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
 * token ticks coalesce into at most one reconcile per `throttleMs` (250ms) while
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
