import { create } from 'zustand';
import {
  isActiveRunStatus,
  isReadonlyDelegatedApproval,
  isSameMessageTriggerMeta,
  mergeOverlaySteeredInputs,
  type ActiveEntityRunSummary,
  type ConnectionState,
  type EffectiveAclView,
  type RelayEnvironment,
  type TransportMode,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { computeMobileInboxUnreadCount } from '../features/inbox/inboxListHelpers';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import type {
  MobileActiveRunStream,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
  MobileFailedRunSummary,
} from '../features/bots/botChatStore';
import { projectStreamMessages } from '../features/bots/streamProjection';
import type { MobileSettledRunActivity } from '../features/bots/streamSettleProjection';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupFailedRun,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../features/groups/groupChatStore';
import type { HostPoolEntryState } from '../features/hosts/hostPool';
import type { MobileProjectSummary } from '../features/projects/projectClient';
import type { NonGmsKeepaliveMode } from '../features/notifications/nonGmsKeepalive';
import type { PushRegistrationStatus } from '../features/notifications/pushRegistration';
import type { MobileLanguage } from '../i18n';
import type { PairedHostCredential } from '../transport/secureStore';

export type RemoteRunTarget =
  | { kind: 'bot'; botId: string; sessionId: string }
  | { kind: 'flow'; flowId: string }
  | { kind: 'group'; groupChatId: string; groupSessionId: string; botId?: string; roundId?: string };

export interface RemoteActiveGroupRunEntry {
  stream: MobileActiveRunStream;
  botId?: string;
  roundId?: string;
}

export interface RemoteQueuedSessionRun {
  runId: string;
  text: string;
  restorePaused?: boolean;
  userPaused?: boolean;
}

export interface RemotePairingProgressState {
  phase:
    | 'idle'
    | 'resolving'
    | 'submitting'
    | 'handshaking'
    | 'awaiting_approval'
    | 'connecting'
    | 'connected'
    | 'error';
  method?: 'qr' | 'manual' | 'short_code';
  verifyCode?: string;
  hostHint?: string;
  errorCode?: string;
  expiresAt?: number;
}

export interface RemoteHostSummarySnapshot {
  botCount: number;
  flowCount: number;
  activeRunCount: number;
  pendingAttentionCount: number;
  serverTime: number;
  hostVersion?: string;
  hostCommit?: string;
  syncRevision?: number;
  onlineDeviceCount?: number;
  uptimeSec?: number;
  platform?: string;
}

export type RemoteCrossHostAttentionItem = MobileAttentionItem & {
  hostId: string;
  hostAlias: string;
};

export interface RemoteConnectionSecurityEvent {
  at: number;
  hostId: string;
  route: string;
  event: string;
}

/** Shared stable empty references so selectors never allocate new arrays on misses. */
export const EMPTY_MESSAGES: readonly MobileChatMessage[] = Object.freeze([]);
export const EMPTY_CONVERSATIONS: readonly MobileConversationItem[] = Object.freeze([]);
export const EMPTY_QUEUED: readonly RemoteQueuedSessionRun[] = Object.freeze([]);
export const EMPTY_GROUP_SESSIONS: readonly MobileGroupSession[] = Object.freeze([]);
export const EMPTY_GROUP_MESSAGES: readonly MobileGroupMessage[] = Object.freeze([]);
export const EMPTY_GROUP_RUNS: readonly RemoteActiveGroupRunEntry[] = Object.freeze([]);
export const EMPTY_ACTIVE_ENTITY_RUNS: readonly ActiveEntityRunSummary[] = Object.freeze([]);

export function isRunStatusActive(status: string | undefined): boolean {
  return isActiveRunStatus(status);
}

function areSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function shallowEqualRecord<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function groupRunListsEqual(
  a: readonly RemoteActiveGroupRunEntry[] | undefined,
  b: readonly RemoteActiveGroupRunEntry[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.stream !== b[i]!.stream || a[i]!.botId !== b[i]!.botId || a[i]!.roundId !== b[i]!.roundId) {
      return false;
    }
  }
  return true;
}

export interface DerivedRunIndexes {
  activeRunsBySession: Record<string, MobileActiveRunStream>;
  activeRunsByGroupSession: Record<string, RemoteActiveGroupRunEntry[]>;
  activeRunByFlow: Record<string, MobileActiveRunStream>;
  activeBotIds: ReadonlySet<string>;
}

function runStreamPriority(status: string | undefined): number {
  if (
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_input' ||
    status === 'dispatching' ||
    status === 'preparing' ||
    status === 'cancelling'
  ) {
    return 2;
  }
  if (status === 'queued') return 1;
  return 0;
}

function shouldReplaceIndexedRun(
  existing: MobileActiveRunStream | undefined,
  candidate: MobileActiveRunStream,
): boolean {
  if (!existing) return true;
  const existingRank = runStreamPriority(existing.status);
  const candidateRank = runStreamPriority(candidate.status);
  if (candidateRank !== existingRank) return candidateRank > existingRank;
  const existingStart = existing.startedAt;
  const candidateStart = candidate.startedAt;
  if (typeof existingStart === 'number' && typeof candidateStart === 'number' && candidateStart !== existingStart) {
    return candidateStart < existingStart;
  }
  if (typeof candidateStart === 'number' && typeof existingStart !== 'number') {
    return true;
  }
  return false;
}

/**
 * Appends a steered user message into the local session message list immediately after
 * `runs.steerActive` confirms live delivery, deduplicating by message ID or `requestId`.
 */
export function appendOptimisticSteeredMessage(
  existing: readonly MobileChatMessage[],
  params: {
    messageId?: string;
    requestId: string;
    text: string;
    runId?: string;
    steered?: boolean;
    createdAt?: number;
  },
): MobileChatMessage[] {
  const id = params.messageId?.trim() || `local-steer-${params.requestId}`;
  if (existing.some((m) => m.id === id || (m.requestId && m.requestId === params.requestId))) {
    return existing as MobileChatMessage[];
  }
  const message: MobileChatMessage = {
    id,
    role: 'user',
    text: params.text,
    createdAt: params.createdAt ?? Date.now(),
    requestId: params.requestId,
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.steered !== false ? { steered: true } : {}),
  };
  return [...existing, message];
}

/**
 * Derives session/group/flow run lookup tables while preserving previous references
 * for untouched slices so unrelated screens do not re-render during active streaming.
 */
export function deriveRunIndexes(
  activeRuns: Record<string, MobileActiveRunStream>,
  runTargets: Record<string, RemoteRunTarget>,
  previous?: DerivedRunIndexes,
): DerivedRunIndexes {
  const bySession: Record<string, MobileActiveRunStream> = {};
  const byGroupSession: Record<string, RemoteActiveGroupRunEntry[]> = {};
  const byFlow: Record<string, MobileActiveRunStream> = {};
  const botIds = new Set<string>();

  for (const [runId, target] of Object.entries(runTargets)) {
    const stream = activeRuns[runId];
    if (!stream) continue;
    if (target.kind === 'bot') {
      if (shouldReplaceIndexedRun(bySession[target.sessionId], stream)) {
        bySession[target.sessionId] = stream;
      }
      if (isRunStatusActive(stream.status)) botIds.add(target.botId);
    } else if (target.kind === 'group') {
      if (isRunStatusActive(stream.status)) {
        const list = byGroupSession[target.groupSessionId] ?? [];
        list.push({ stream, botId: target.botId, roundId: target.roundId });
        byGroupSession[target.groupSessionId] = list;
        if (target.botId) botIds.add(target.botId);
      }
    } else {
      if (shouldReplaceIndexedRun(byFlow[target.flowId], stream)) {
        byFlow[target.flowId] = stream;
      }
    }
  }

  // Preserve individual group-session array references when unchanged.
  if (previous) {
    for (const [sid, list] of Object.entries(byGroupSession)) {
      const prevList = previous.activeRunsByGroupSession[sid];
      if (prevList && groupRunListsEqual(prevList, list)) {
        byGroupSession[sid] = prevList;
      }
    }
  }

  const nextBySession =
    previous && shallowEqualRecord(previous.activeRunsBySession, bySession) ? previous.activeRunsBySession : bySession;
  const nextByGroupSession =
    previous && shallowEqualRecord(previous.activeRunsByGroupSession, byGroupSession)
      ? previous.activeRunsByGroupSession
      : byGroupSession;
  const nextByFlow =
    previous && shallowEqualRecord(previous.activeRunByFlow, byFlow) ? previous.activeRunByFlow : byFlow;
  const nextBotIds = previous && areSetsEqual(previous.activeBotIds, botIds) ? previous.activeBotIds : botIds;

  return {
    activeRunsBySession: nextBySession,
    activeRunsByGroupSession: nextByGroupSession,
    activeRunByFlow: nextByFlow,
    activeBotIds: nextBotIds,
  };
}

function isTerminalRunStatus(status: string | undefined): boolean {
  return (
    status === 'succeeded' ||
    status === 'partial' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  );
}

function isSameStructuredValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isSameStructuredValue(a[i], b[i])) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  let aDefined = 0;
  for (const key of Object.keys(aRec)) {
    if (aRec[key] === undefined) continue;
    aDefined++;
    if (!isSameStructuredValue(aRec[key], bRec[key])) return false;
  }
  let bDefined = 0;
  for (const key of Object.keys(bRec)) {
    if (bRec[key] !== undefined) bDefined++;
  }
  return aDefined === bDefined;
}

/**
 * Guards against stale batched deltas overwriting a newer `catchUpRun` snapshot
 * or regressing an already-settled terminal run state.
 */
export function shouldApplyRunSnapshot(prev: MobileActiveRunStream | undefined, next: MobileActiveRunStream): boolean {
  if (!prev) return true;
  if (prev === next) return false;
  const prevSeq = prev.lastSeq ?? 0;
  const nextSeq = next.lastSeq ?? 0;
  if (isTerminalRunStatus(prev.status) && !isTerminalRunStatus(next.status) && nextSeq <= prevSeq) {
    return false;
  }
  if (nextSeq < prevSeq) return false;
  if (
    nextSeq === prevSeq &&
    prev.status === next.status &&
    prev.text === next.text &&
    prev.reasoningText === next.reasoningText &&
    prev.startedAt === next.startedAt &&
    prev.endedAt === next.endedAt &&
    prev.error === next.error &&
    isSameMessageTriggerMeta(prev.trigger, next.trigger) &&
    isSameStructuredValue(prev.steps, next.steps) &&
    isSameStructuredValue(prev.stepNotes, next.stepNotes) &&
    isSameStructuredValue(prev.toolPreparing, next.toolPreparing) &&
    isSameStructuredValue(prev.stepResults, next.stepResults) &&
    isSameStructuredValue(prev.uiBlocks, next.uiBlocks) &&
    isSameStructuredValue(
      (prev as MobileActiveRunStream & { steeredInputs?: unknown }).steeredInputs,
      (next as MobileActiveRunStream & { steeredInputs?: unknown }).steeredInputs,
    ) &&
    isSameStructuredValue(prev.errorDetail, next.errorDetail)
  ) {
    return false;
  }
  return true;
}

/**
 * Coalesces high-frequency streaming deltas into bounded flush frames (default 24ms)
 * while allowing immediate flushes on terminal events (`settled` / `error`).
 */
export function createStreamBatcher<T>(onFlush: (batch: ReadonlyMap<string, T>) => void, intervalMs = 24) {
  let pending = new Map<string, T>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flushNow = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const batch = pending;
    pending = new Map<string, T>();
    onFlush(batch);
  };

  return {
    enqueue(key: string, value: T, immediate = false) {
      pending.set(key, value);
      if (immediate) {
        flushNow();
        return;
      }
      if (timer === null) {
        timer = setTimeout(flushNow, intervalMs);
      }
    },
    delete(key: string) {
      pending.delete(key);
    },
    flushNow,
    clear() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending.clear();
    },
  };
}

export type WorkspaceHydrationState = 'empty' | 'cached' | 'live';

export interface HostSessionStoreState {
  bootReady: boolean;
  demoMode: boolean;
  hydrationState: WorkspaceHydrationState;
  quietStartUntil: number;
  quietFallbackRoute: TransportMode | null;
  language: MobileLanguage;
  testEntryEnabled: boolean;
  relayEnv: RelayEnvironment;
  connectionState: ConnectionState;
  hostOnlineEpoch: number;
  pairingState: RemotePairingProgressState;
  activeHost: PairedHostCredential | null;
  hostPoolEntries: HostPoolEntryState[];
  pushStatus: PushRegistrationStatus | null;
  gmsAvailable: boolean;
  nonGmsKeepaliveMode: NonGmsKeepaliveMode;
  hostSummary: RemoteHostSummarySnapshot | null;
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  securityEvents: RemoteConnectionSecurityEvent[];
  patch: (partial: Partial<Omit<HostSessionStoreState, 'patch'>>) => void;
}

const EMPTY_CAPABILITIES: ReadonlySet<string> = new Set();

export const useHostSessionStore = create<HostSessionStoreState>((set) => ({
  bootReady: false,
  demoMode: false,
  hydrationState: 'empty',
  quietStartUntil: 0,
  quietFallbackRoute: null,
  language: 'en',
  testEntryEnabled: false,
  relayEnv: 'production',
  connectionState: { kind: 'unpaired' },
  hostOnlineEpoch: 0,
  pairingState: { phase: 'idle' },
  activeHost: null,
  hostPoolEntries: [],
  pushStatus: null,
  gmsAvailable: true,
  nonGmsKeepaliveMode: 'auto',
  hostSummary: null,
  effectiveAcl: null,
  hostCapabilities: EMPTY_CAPABILITIES,
  securityEvents: [],
  patch: (partial) =>
    set((state) => {
      const nextConnection = partial.connectionState;
      const becameOnline =
        nextConnection !== undefined && nextConnection.kind === 'online' && state.connectionState.kind !== 'online';
      if (becameOnline && partial.hostOnlineEpoch === undefined) {
        return { ...partial, hostOnlineEpoch: state.hostOnlineEpoch + 1 };
      }
      return partial;
    }),
}));

export interface ProjectFsChangeSignal {
  revision: number;
  manifestChanged: boolean;
  automationsChanged: boolean;
  relPaths: string[];
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
}

export function makeProjectFsEventKey(hostId: string, projectId: string): string {
  return `${hostId}:${projectId}`;
}

export interface RosterStoreState {
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: MobileGroupChat[];
  projects: MobileProjectSummary[];
  projectFsEventsByKey: Record<string, ProjectFsChangeSignal>;
  recordProjectFsEvent: (
    hostId: string,
    projectId: string,
    payload?: {
      manifestChanged?: boolean;
      automationsChanged?: boolean;
      relPaths?: readonly string[];
      transcribeProgress?: ProjectFsChangeSignal['transcribeProgress'];
    },
  ) => void;
  patch: (partial: Partial<Omit<RosterStoreState, 'patch' | 'recordProjectFsEvent'>>) => void;
}

export const useRosterStore = create<RosterStoreState>((set) => ({
  bots: [],
  botGroups: [],
  sidebarPrefs: null,
  groupChats: [],
  projects: [],
  projectFsEventsByKey: {},
  recordProjectFsEvent: (hostId, projectId, payload) =>
    set((state) => {
      const key = makeProjectFsEventKey(hostId, projectId);
      const prev = state.projectFsEventsByKey[key];
      const nextPaths = Array.isArray(payload?.relPaths)
        ? payload.relPaths.filter((p): p is string => typeof p === 'string').slice(0, 64)
        : [];
      return {
        projectFsEventsByKey: {
          ...state.projectFsEventsByKey,
          [key]: {
            revision: (prev?.revision ?? 0) + 1,
            manifestChanged: Boolean(payload?.manifestChanged),
            automationsChanged: Boolean(payload?.automationsChanged),
            relPaths: nextPaths,
            ...(payload?.transcribeProgress ? { transcribeProgress: payload.transcribeProgress } : {}),
          },
        },
      };
    }),
  patch: (partial) => set(partial),
}));

export interface ChatStoreState {
  conversationsByBot: Record<string, MobileConversationItem[]>;
  messagesBySession: Record<string, MobileChatMessage[]>;
  hasMoreBySession: Record<string, boolean>;
  queuedBySession: Record<string, RemoteQueuedSessionRun[]>;
  groupSessionsByChat: Record<string, MobileGroupSession[]>;
  groupMessagesBySession: Record<string, MobileGroupMessage[]>;
  memoryEpochByBot: Record<string, number>;
  setSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  bumpBotMemoryEpoch: (botId: string, epoch: number) => void;
  patch: (partial: Partial<Omit<ChatStoreState, 'patch' | 'setSessionMessages' | 'bumpBotMemoryEpoch'>>) => void;
}

export const useChatStore = create<ChatStoreState>((set) => ({
  conversationsByBot: {},
  messagesBySession: {},
  hasMoreBySession: {},
  queuedBySession: {},
  groupSessionsByChat: {},
  groupMessagesBySession: {},
  memoryEpochByBot: {},
  setSessionMessages: (sessionId, incoming) =>
    set((state) => {
      const prev = state.messagesBySession[sessionId];
      const projected = prev ? projectStreamMessages(prev, incoming) : [...incoming];
      if (prev === projected) return state;
      return {
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: projected,
        },
      };
    }),
  bumpBotMemoryEpoch: (botId, epoch) =>
    set((state) => {
      if (!botId) return state;
      const prev = state.memoryEpochByBot[botId] ?? 0;
      const next = Number.isFinite(epoch) && epoch > prev ? epoch : prev + 1;
      if (next === prev) return state;
      return {
        memoryEpochByBot: {
          ...state.memoryEpochByBot,
          [botId]: next,
        },
      };
    }),
  patch: (partial) => set(partial),
}));

export function makeSessionUsageKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

const SETTLED_ACTIVITY_CAP = 30;

export interface RunStreamStoreState extends DerivedRunIndexes {
  activeRuns: Record<string, MobileActiveRunStream>;
  runTargets: Record<string, RemoteRunTarget>;
  activeEntityRuns: readonly ActiveEntityRunSummary[];
  failedRunBySession: Record<string, MobileFailedRunSummary>;
  failedRunsByGroupSession: Record<string, MobileGroupFailedRun[]>;
  dismissedFailedRunIds: ReadonlySet<string>;
  usageTickBySession: Record<string, number>;
  settledRunActivityByRunId: Record<string, MobileSettledRunActivity>;
  syncRuns: (activeRuns: Record<string, MobileActiveRunStream>, runTargets: Record<string, RemoteRunTarget>) => void;
  setActiveEntityRuns: (runs: readonly ActiveEntityRunSummary[]) => void;
  removeActiveEntityRunByRunId: (runId: string) => void;
  removeActiveEntityRunByEntity: (entityKind: ActiveEntityRunSummary['entityKind'], entityId: string) => void;
  reconcileActiveFlowRuns: (flows: readonly { id: string; activeRunStatus?: string }[]) => void;
  updateActiveRuns: (
    updater: (prev: Record<string, MobileActiveRunStream>) => Record<string, MobileActiveRunStream>,
  ) => void;
  updateRunTargets: (updater: (prev: Record<string, RemoteRunTarget>) => Record<string, RemoteRunTarget>) => void;
  bumpSessionUsageTick: (sessionKey: string) => void;
  recordSettledRunActivity: (activity: MobileSettledRunActivity) => void;
  clearActiveRuns: () => void;
  setSessionFailedRun: (sessionId: string, failed: MobileFailedRunSummary | null) => void;
  dismissSessionFailedRun: (sessionId: string, runId: string) => void;
  setGroupSessionFailedRuns: (groupSessionId: string, runs: readonly MobileGroupFailedRun[]) => void;
  upsertGroupSessionFailedRun: (groupSessionId: string, failed: MobileGroupFailedRun) => void;
  dismissGroupSessionFailedRun: (groupSessionId: string, runId: string) => void;
  removeGroupSessionFailedRun: (groupSessionId: string, runId: string) => void;
  recordOptimisticSteeredInput: (runId: string, entry: { id: string; text: string; createdAt?: number }) => void;
  clearAllFailedRuns: () => void;
}

export const useRunStreamStore = create<RunStreamStoreState>((set) => ({
  activeRuns: {},
  runTargets: {},
  activeRunsBySession: {},
  activeRunsByGroupSession: {},
  activeRunByFlow: {},
  activeBotIds: new Set<string>(),
  activeEntityRuns: EMPTY_ACTIVE_ENTITY_RUNS,
  failedRunBySession: {},
  failedRunsByGroupSession: {},
  dismissedFailedRunIds: new Set<string>(),
  usageTickBySession: {},
  settledRunActivityByRunId: {},
  setActiveEntityRuns: (runs) => set({ activeEntityRuns: runs.length > 0 ? runs : EMPTY_ACTIVE_ENTITY_RUNS }),
  removeActiveEntityRunByRunId: (runId) =>
    set((state) => {
      if (!runId || state.activeEntityRuns.length === 0) return state;
      const next = state.activeEntityRuns.filter((r) => r.runId !== runId);
      if (next.length === state.activeEntityRuns.length) return state;
      return { activeEntityRuns: next.length > 0 ? next : EMPTY_ACTIVE_ENTITY_RUNS };
    }),
  removeActiveEntityRunByEntity: (entityKind, entityId) =>
    set((state) => {
      if (!entityId || state.activeEntityRuns.length === 0) return state;
      const next = state.activeEntityRuns.filter((r) => !(r.entityKind === entityKind && r.entityId === entityId));
      if (next.length === state.activeEntityRuns.length) return state;
      return { activeEntityRuns: next.length > 0 ? next : EMPTY_ACTIVE_ENTITY_RUNS };
    }),
  reconcileActiveFlowRuns: (flows) =>
    set((state) => {
      if (state.activeEntityRuns.length === 0) return state;
      const flowActiveById = new Map<string, boolean>();
      for (const f of flows) {
        flowActiveById.set(
          f.id,
          f.activeRunStatus === 'queued' ||
            f.activeRunStatus === 'preparing' ||
            f.activeRunStatus === 'running' ||
            f.activeRunStatus === 'waiting' ||
            f.activeRunStatus === 'dispatching' ||
            f.activeRunStatus === 'cancelling',
        );
      }
      const next = state.activeEntityRuns.filter((r) => {
        if (r.entityKind !== 'flow') return true;
        return flowActiveById.get(r.entityId) === true;
      });
      if (next.length === state.activeEntityRuns.length) return state;
      return { activeEntityRuns: next.length > 0 ? next : EMPTY_ACTIVE_ENTITY_RUNS };
    }),
  syncRuns: (activeRuns, runTargets) =>
    set((state) => {
      if (state.activeRuns === activeRuns && state.runTargets === runTargets) return state;
      const derived = deriveRunIndexes(activeRuns, runTargets, state);
      return {
        activeRuns,
        runTargets,
        ...derived,
      };
    }),
  updateActiveRuns: (updater) =>
    set((state) => {
      const nextActiveRuns = updater(state.activeRuns);
      if (nextActiveRuns === state.activeRuns) return state;
      const derived = deriveRunIndexes(nextActiveRuns, state.runTargets, state);
      return {
        activeRuns: nextActiveRuns,
        ...derived,
      };
    }),
  updateRunTargets: (updater) =>
    set((state) => {
      const nextRunTargets = updater(state.runTargets);
      if (nextRunTargets === state.runTargets) return state;
      const derived = deriveRunIndexes(state.activeRuns, nextRunTargets, state);
      return {
        runTargets: nextRunTargets,
        ...derived,
      };
    }),
  bumpSessionUsageTick: (sessionKey) =>
    set((state) => {
      if (!sessionKey) return state;
      return {
        usageTickBySession: {
          ...state.usageTickBySession,
          [sessionKey]: (state.usageTickBySession[sessionKey] ?? 0) + 1,
        },
      };
    }),
  recordSettledRunActivity: (activity) =>
    set((state) => {
      const next = { ...state.settledRunActivityByRunId };
      delete next[activity.runId];
      next[activity.runId] = activity;
      const keys = Object.keys(next);
      while (keys.length > SETTLED_ACTIVITY_CAP) {
        const oldest = keys.shift();
        if (oldest) delete next[oldest];
      }
      return { settledRunActivityByRunId: next };
    }),
  clearActiveRuns: () =>
    set((state) => {
      if (
        Object.keys(state.activeRuns).length === 0 &&
        Object.keys(state.runTargets).length === 0 &&
        state.activeEntityRuns.length === 0 &&
        Object.keys(state.usageTickBySession).length === 0 &&
        Object.keys(state.settledRunActivityByRunId).length === 0
      ) {
        return state;
      }
      return {
        activeRuns: {},
        runTargets: {},
        activeRunsBySession: {},
        activeRunsByGroupSession: {},
        activeRunByFlow: {},
        activeBotIds: new Set<string>(),
        activeEntityRuns: EMPTY_ACTIVE_ENTITY_RUNS,
        usageTickBySession: {},
        settledRunActivityByRunId: {},
      };
    }),
  setSessionFailedRun: (sessionId, failed) =>
    set((state) => {
      if (!failed) {
        if (!(sessionId in state.failedRunBySession)) return state;
        const next = { ...state.failedRunBySession };
        delete next[sessionId];
        return { failedRunBySession: next };
      }
      const prev = state.failedRunBySession[sessionId];
      if (prev && prev.runId === failed.runId) {
        const merged: MobileFailedRunSummary = {
          ...prev,
          ...failed,
          // A late settled event has no Inbox state. Only the host snapshot can undo dismissal.
          errorDismissed: failed.errorDismissed ?? prev.errorDismissed,
          errorDetail: failed.errorDetail ?? prev.errorDetail,
          startedAt: failed.startedAt ?? prev.startedAt,
          endedAt: failed.endedAt ?? prev.endedAt,
          durationMs: failed.durationMs ?? prev.durationMs,
          modelLabel: failed.modelLabel ?? prev.modelLabel,
          reasoningText:
            failed.reasoningText && failed.reasoningText.length >= (prev.reasoningText?.length ?? 0)
              ? failed.reasoningText
              : (prev.reasoningText ?? failed.reasoningText),
          steps: failed.steps && failed.steps.length > 0 ? failed.steps : prev.steps,
          stepNotes: failed.stepNotes && failed.stepNotes.length > 0 ? failed.stepNotes : prev.stepNotes,
          userMessageId: failed.userMessageId ?? prev.userMessageId,
          trigger: failed.trigger ?? prev.trigger,
          triggerKind: failed.triggerKind ?? prev.triggerKind,
          scheduleId: failed.scheduleId ?? prev.scheduleId,
          retryable: failed.retryable ?? prev.retryable,
          // Keep 'live' once marked live so a subsequent hydration does not re-trigger or lose semantics.
          source: prev.source === 'live' ? 'live' : (failed.source ?? prev.source),
        };
        const unchanged =
          prev.status === merged.status &&
          prev.error === merged.error &&
          prev.errorDismissed === merged.errorDismissed &&
          prev.modelLabel === merged.modelLabel &&
          prev.durationMs === merged.durationMs &&
          prev.userMessageId === merged.userMessageId &&
          prev.startedAt === merged.startedAt &&
          prev.trigger?.kind === merged.trigger?.kind &&
          prev.trigger?.label === merged.trigger?.label &&
          prev.trigger?.sourceId === merged.trigger?.sourceId &&
          prev.triggerKind === merged.triggerKind &&
          prev.scheduleId === merged.scheduleId &&
          prev.retryable === merged.retryable &&
          prev.source === merged.source &&
          prev.reasoningText === merged.reasoningText &&
          (prev.steps?.length ?? 0) === (merged.steps?.length ?? 0) &&
          (prev.stepNotes?.length ?? 0) === (merged.stepNotes?.length ?? 0) &&
          prev.stepNotes?.at(-1)?.id === merged.stepNotes?.at(-1)?.id &&
          JSON.stringify(prev.errorDetail ?? null) === JSON.stringify(merged.errorDetail ?? null);
        if (unchanged) return state;
        return {
          failedRunBySession: {
            ...state.failedRunBySession,
            [sessionId]: merged,
          },
        };
      }
      return {
        failedRunBySession: {
          ...state.failedRunBySession,
          [sessionId]: failed,
        },
      };
    }),
  dismissSessionFailedRun: (sessionId, runId) =>
    set((state) => {
      const failed = state.failedRunBySession[sessionId];
      if (failed?.runId !== runId || failed.errorDismissed) return state;
      return {
        failedRunBySession: {
          ...state.failedRunBySession,
          [sessionId]: { ...failed, errorDismissed: true },
        },
      };
    }),
  setGroupSessionFailedRuns: (groupSessionId, runs) =>
    set((state) => {
      const prev = state.failedRunsByGroupSession[groupSessionId] ?? [];
      const prevById = new Map(prev.map((item) => [item.runId, item]));
      const filtered: MobileGroupFailedRun[] = [];
      for (const item of runs) {
        if (state.dismissedFailedRunIds.has(item.runId)) continue;
        const existing = prevById.get(item.runId);
        if (existing) {
          filtered.push({
            ...existing,
            ...item,
            errorDetail: item.errorDetail ?? existing.errorDetail,
            reasoningText:
              item.reasoningText && item.reasoningText.length >= (existing.reasoningText?.length ?? 0)
                ? item.reasoningText
                : (existing.reasoningText ?? item.reasoningText),
            steps: item.steps && item.steps.length > 0 ? item.steps : existing.steps,
            stepNotes: item.stepNotes && item.stepNotes.length > 0 ? item.stepNotes : existing.stepNotes,
            source: existing.source === 'live' ? 'live' : (item.source ?? existing.source),
          });
        } else {
          filtered.push(item);
        }
      }
      if (filtered.length === 0) {
        if (!(groupSessionId in state.failedRunsByGroupSession)) return state;
        const next = { ...state.failedRunsByGroupSession };
        delete next[groupSessionId];
        return { failedRunsByGroupSession: next };
      }
      return {
        failedRunsByGroupSession: {
          ...state.failedRunsByGroupSession,
          [groupSessionId]: filtered,
        },
      };
    }),
  upsertGroupSessionFailedRun: (groupSessionId, failed) =>
    set((state) => {
      if (state.dismissedFailedRunIds.has(failed.runId)) return state;
      const prev = state.failedRunsByGroupSession[groupSessionId] ?? [];
      const idx = prev.findIndex((item) => item.runId === failed.runId);
      const nextList =
        idx >= 0 ? prev.map((item, i) => (i === idx ? { ...item, ...failed } : item)) : [...prev, failed].slice(-10);
      return {
        failedRunsByGroupSession: {
          ...state.failedRunsByGroupSession,
          [groupSessionId]: nextList,
        },
      };
    }),
  dismissGroupSessionFailedRun: (groupSessionId, runId) =>
    set((state) => {
      const nextDismissed = new Set(state.dismissedFailedRunIds);
      nextDismissed.add(runId);
      const prev = state.failedRunsByGroupSession[groupSessionId];
      if (!prev) return { dismissedFailedRunIds: nextDismissed };
      const remaining = prev.filter((item) => item.runId !== runId);
      const nextMap = { ...state.failedRunsByGroupSession };
      if (remaining.length > 0) nextMap[groupSessionId] = remaining;
      else delete nextMap[groupSessionId];
      return {
        dismissedFailedRunIds: nextDismissed,
        failedRunsByGroupSession: nextMap,
      };
    }),
  removeGroupSessionFailedRun: (groupSessionId, runId) =>
    set((state) => {
      const prev = state.failedRunsByGroupSession[groupSessionId];
      if (!prev?.some((item) => item.runId === runId)) return state;
      const remaining = prev.filter((item) => item.runId !== runId);
      const nextMap = { ...state.failedRunsByGroupSession };
      if (remaining.length > 0) nextMap[groupSessionId] = remaining;
      else delete nextMap[groupSessionId];
      return { failedRunsByGroupSession: nextMap };
    }),
  recordOptimisticSteeredInput: (runId, entry) =>
    set((state) => {
      const current = state.activeRuns[runId];
      const text = entry.text.trim();
      if (!current || !text) return state;
      const nextSteered = mergeOverlaySteeredInputs(current.steeredInputs, [
        {
          id: entry.id.trim() || `steer-${Date.now()}`,
          text,
          createdAt: entry.createdAt ?? Date.now(),
        },
      ]);
      if (nextSteered === current.steeredInputs) return state;
      const nextActiveRuns = {
        ...state.activeRuns,
        [runId]: {
          ...current,
          steeredInputs: nextSteered,
        },
      };
      const derived = deriveRunIndexes(nextActiveRuns, state.runTargets, state);
      return {
        activeRuns: nextActiveRuns,
        ...derived,
      };
    }),
  clearAllFailedRuns: () =>
    set({
      failedRunBySession: {},
      failedRunsByGroupSession: {},
      dismissedFailedRunIds: new Set<string>(),
    }),
}));

export interface FlowStoreState {
  flows: MobileFlowSummary[];
  flowGroups: MobileFlowGroup[];
  schedules: MobileScheduleSummary[];
  patch: (partial: Partial<Omit<FlowStoreState, 'patch'>>) => void;
}

export const useFlowStore = create<FlowStoreState>((set) => ({
  flows: [],
  flowGroups: [],
  schedules: [],
  patch: (partial) => set(partial),
}));

export interface AttentionStoreState {
  attentions: MobileAttentionItem[];
  allPendingAttentions: RemoteCrossHostAttentionItem[];
  pendingAttentionCount: number;
  inboxUnreadCount: number;
  unifiedInbox: UnifiedInboxSnapshot | null;
  unifiedInboxByHost: Record<string, UnifiedInboxSnapshot>;
  syncAttentions: (attentions: MobileAttentionItem[], allPendingAttentions: RemoteCrossHostAttentionItem[]) => void;
  syncUnifiedInbox: (
    hostId: string,
    snapshot: UnifiedInboxSnapshot | null,
    activeHostId?: string,
    options?: { force?: boolean },
  ) => void;
  setActiveHostUnifiedInbox: (activeHostId: string | null) => void;
  clearAllUnifiedInbox: () => void;
}

function computeMobileBadgeCount(
  attentions: readonly MobileAttentionItem[],
  allPendingAttentions: readonly RemoteCrossHostAttentionItem[],
  unifiedInboxByHost: Record<string, UnifiedInboxSnapshot>,
): number {
  const actionableAllPending = allPendingAttentions.filter(
    (item) => item.status === 'pending' && !isReadonlyDelegatedApproval(item),
  );
  const hostEntries = Object.entries(unifiedInboxByHost);
  if (hostEntries.length > 0) {
    let total = 0;
    const coveredHosts = new Set<string>();
    for (const [hid, snap] of hostEntries) {
      coveredHosts.add(hid);
      total += snap.counts.actionable;
    }
    for (const item of actionableAllPending) {
      if (!coveredHosts.has(item.hostId)) total += 1;
    }
    return total;
  }
  return actionableAllPending.length > 0
    ? actionableAllPending.length
    : attentions.filter((a) => a.status === 'pending' && !isReadonlyDelegatedApproval(a)).length;
}

// Inbox events carry no private IDs. Reconcile only explicit, matching entries from the
// accepted principal-scoped snapshot. A truncated or degraded list cannot imply a restore.
function reconcileFailedReplyDismissals(snapshot: UnifiedInboxSnapshot): void {
  const store = useRunStreamStore.getState();
  const apply = (
    item: UnifiedInboxSnapshot['items'][number] | UnifiedInboxSnapshot['resolved'][number],
    dismissed: boolean,
  ) => {
    if (item.kind !== 'failed_bot_turn' && item.kind !== 'switch_offer') return;
    const { kind, sessionId, runId } = item.entity;
    if (kind !== 'bot' || !sessionId || !runId) return;
    const failed = store.failedRunBySession[sessionId];
    if (failed?.runId !== runId || Boolean(failed.errorDismissed) === dismissed) return;
    store.setSessionFailedRun(sessionId, { ...failed, errorDismissed: dismissed });
  };
  for (const item of snapshot.resolved) {
    if (item.status === 'dismissed') apply(item, true);
  }
  for (const item of snapshot.items) apply(item, false);
}

export const useAttentionStore = create<AttentionStoreState>((set, get) => ({
  attentions: [],
  allPendingAttentions: [],
  pendingAttentionCount: 0,
  inboxUnreadCount: 0,
  unifiedInbox: null,
  unifiedInboxByHost: {},
  syncAttentions: (attentions, allPendingAttentions) =>
    set((state) => {
      const pendingAttentionCount = computeMobileBadgeCount(attentions, allPendingAttentions, state.unifiedInboxByHost);
      if (
        state.attentions === attentions &&
        state.allPendingAttentions === allPendingAttentions &&
        state.pendingAttentionCount === pendingAttentionCount
      ) {
        return state;
      }
      return { attentions, allPendingAttentions, pendingAttentionCount };
    }),
  syncUnifiedInbox: (hostId, snapshot, activeHostId, options) => {
    set((state) => {
      if (snapshot && !options?.force) {
        const prev = state.unifiedInboxByHost[hostId];
        if (
          prev &&
          typeof prev.revision === 'number' &&
          typeof snapshot.revision === 'number' &&
          snapshot.revision < prev.revision &&
          snapshot.generatedAt <= prev.generatedAt
        ) {
          return state;
        }
      }
      const nextByHost = { ...state.unifiedInboxByHost };
      if (snapshot) nextByHost[hostId] = snapshot;
      else delete nextByHost[hostId];
      const nextActive =
        activeHostId && hostId === activeHostId
          ? snapshot
          : activeHostId
            ? (nextByHost[activeHostId] ?? null)
            : snapshot;
      const pendingAttentionCount = computeMobileBadgeCount(state.attentions, state.allPendingAttentions, nextByHost);
      const inboxUnreadCount = computeMobileInboxUnreadCount(nextByHost);
      return {
        unifiedInbox: nextActive,
        unifiedInboxByHost: nextByHost,
        pendingAttentionCount,
        inboxUnreadCount,
      };
    });
    if (snapshot && activeHostId === hostId && get().unifiedInbox === snapshot) {
      reconcileFailedReplyDismissals(snapshot);
    }
  },
  setActiveHostUnifiedInbox: (activeHostId) =>
    set((state) => ({
      unifiedInbox: activeHostId ? (state.unifiedInboxByHost[activeHostId] ?? null) : null,
    })),
  clearAllUnifiedInbox: () =>
    set((state) => ({
      unifiedInbox: null,
      unifiedInboxByHost: {},
      pendingAttentionCount: computeMobileBadgeCount(state.attentions, state.allPendingAttentions, {}),
      inboxUnreadCount: 0,
    })),
}));

/** Fine-grained selector hooks for screens and leaf components. */
export const useMobileLanguage = () => useHostSessionStore((s) => s.language);
export const usePendingAttentionCount = () => useAttentionStore((s) => s.pendingAttentionCount);
export const useInboxUnreadCount = () => useAttentionStore((s) => s.inboxUnreadCount);
export const useSessionMessages = (sessionId: string | undefined): readonly MobileChatMessage[] =>
  useChatStore((s) => (sessionId ? (s.messagesBySession[sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES));
export const useSessionHasMore = (sessionId: string | undefined): boolean =>
  useChatStore((s) => (sessionId ? Boolean(s.hasMoreBySession[sessionId]) : false));
export const useSessionQueued = (sessionId: string | undefined): readonly RemoteQueuedSessionRun[] =>
  useChatStore((s) => (sessionId ? (s.queuedBySession[sessionId] ?? EMPTY_QUEUED) : EMPTY_QUEUED));
export const useBotConversations = (botId: string | undefined): readonly MobileConversationItem[] =>
  useChatStore((s) => (botId ? (s.conversationsByBot[botId] ?? EMPTY_CONVERSATIONS) : EMPTY_CONVERSATIONS));
export const useSessionUsageTick = (hostId: string | undefined, sessionId: string | undefined): number =>
  useRunStreamStore((s) =>
    hostId && sessionId ? (s.usageTickBySession[makeSessionUsageKey(hostId, sessionId)] ?? 0) : 0,
  );
export const useSessionFailedRun = (sessionId: string | undefined): MobileFailedRunSummary | undefined =>
  useRunStreamStore((s) => (sessionId ? s.failedRunBySession[sessionId] : undefined));
export const useGroupSessions = (groupChatId: string): readonly MobileGroupSession[] =>
  useChatStore((s) => s.groupSessionsByChat[groupChatId] ?? EMPTY_GROUP_SESSIONS);
export const useGroupMessages = (sessionId: string | undefined): readonly MobileGroupMessage[] =>
  useChatStore((s) =>
    sessionId ? (s.groupMessagesBySession[sessionId] ?? EMPTY_GROUP_MESSAGES) : EMPTY_GROUP_MESSAGES,
  );
export const useFlowLiveRun = (flowId: string | undefined): MobileActiveRunStream | undefined =>
  useRunStreamStore((s) => (flowId ? s.activeRunByFlow[flowId] : undefined));

export function resetAllRemoteStores(): void {
  useHostSessionStore.setState({
    bootReady: false,
    hydrationState: 'empty',
    quietStartUntil: 0,
    quietFallbackRoute: null,
    language: 'en',
    testEntryEnabled: false,
    relayEnv: 'production',
    connectionState: { kind: 'unpaired' },
    pairingState: { phase: 'idle' },
    activeHost: null,
    demoMode: false,
    hostPoolEntries: [],
    pushStatus: null,
    gmsAvailable: true,
    nonGmsKeepaliveMode: 'auto',
    hostSummary: null,
    effectiveAcl: null,
    hostCapabilities: EMPTY_CAPABILITIES,
    securityEvents: [],
  });
  useRosterStore.setState({
    bots: [],
    botGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    projects: [],
    projectFsEventsByKey: {},
  });
  useChatStore.setState({
    conversationsByBot: {},
    messagesBySession: {},
    hasMoreBySession: {},
    queuedBySession: {},
    groupSessionsByChat: {},
    groupMessagesBySession: {},
    memoryEpochByBot: {},
  });
  useRunStreamStore.setState({
    activeRuns: {},
    runTargets: {},
    activeRunsBySession: {},
    activeRunsByGroupSession: {},
    activeRunByFlow: {},
    activeBotIds: new Set<string>(),
    activeEntityRuns: EMPTY_ACTIVE_ENTITY_RUNS,
    failedRunBySession: {},
    dismissedFailedRunIds: new Set<string>(),
    usageTickBySession: {},
    settledRunActivityByRunId: {},
  });
  useFlowStore.setState({
    flows: [],
    flowGroups: [],
    schedules: [],
  });
  useAttentionStore.setState({
    attentions: [],
    allPendingAttentions: [],
    pendingAttentionCount: 0,
    inboxUnreadCount: 0,
    unifiedInbox: null,
    unifiedInboxByHost: {},
  });
}
