import { create } from 'zustand';
import {
  compareRemoteVersion,
  type RemoteHostRestartingEventPayload,
  type RemoteHostUpdateState,
} from '@tidehand/remote-protocol';

/** Maximum time mobile waits in calm "restarting" UI before surfacing a timeout warning. */
export const HOST_UPDATE_RESTART_TIMEOUT_MS = 180_000;

export interface HostRestartTracker {
  fromVersion: string;
  targetVersion: string;
  startedAt: number;
  deadlineAt: number;
  status: 'restarting' | 'timed_out';
}

export interface HostUpdateEntry {
  state: RemoteHostUpdateState | null;
  loading: boolean;
  checking: boolean;
  installing: boolean;
  lastErrorCode: string | null;
  restartTracker: HostRestartTracker | null;
}

export interface SetHostStateResult {
  clearedAbortedRestart?: {
    errorCode?: string;
  };
}

export type ReconnectVersionOutcome =
  | { outcome: 'none' }
  | { outcome: 'succeeded'; fromVersion: string; newVersion: string; targetVersion: string }
  | { outcome: 'unchanged'; fromVersion: string; targetVersion: string };

const EMPTY_ENTRY: HostUpdateEntry = {
  state: null,
  loading: false,
  checking: false,
  installing: false,
  lastErrorCode: null,
  restartTracker: null,
};

interface HostUpdateStoreState {
  byHost: Record<string, HostUpdateEntry>;
  setHostState: (hostId: string, state: RemoteHostUpdateState, nowMs?: number) => SetHostStateResult;
  setFlags: (
    hostId: string,
    patch: Partial<Pick<HostUpdateEntry, 'loading' | 'checking' | 'installing' | 'lastErrorCode'>>,
  ) => void;
  armRestartTracker: (
    hostId: string,
    info: Pick<RemoteHostRestartingEventPayload, 'fromVersion' | 'targetVersion'> & { startedAt?: number },
    nowMs?: number,
  ) => void;
  clearRestartTracker: (hostId: string) => void;
  checkTimeouts: (nowMs?: number) => string[];
  reconcileReconnectVersion: (hostId: string, observedVersion: string | undefined) => ReconnectVersionOutcome;
  resetHost: (hostId: string) => void;
  resetAll: () => void;
}

function getEntry(byHost: Record<string, HostUpdateEntry>, hostId: string): HostUpdateEntry {
  return byHost[hostId] ?? EMPTY_ENTRY;
}

/** Returns true while a host is within its expected post-update restart transition window. */
export function isHostUpdateRestarting(entry: HostUpdateEntry | undefined, nowMs = Date.now()): boolean {
  const tracker = entry?.restartTracker;
  return Boolean(tracker && tracker.status === 'restarting' && nowMs < tracker.deadlineAt);
}

/**
 * Shared per-host store for Owner-only remote host update state, download progress,
 * drain status, and post-restart reconnect verification (`host-update-v1`).
 */
export const useHostUpdateStore = create<HostUpdateStoreState>((set, get) => ({
  byHost: {},

  setHostState(hostId, state, nowMs = Date.now()) {
    let result: SetHostStateResult = {};
    set((prev) => {
      const current = getEntry(prev.byHost, hostId);
      let restartTracker = current.restartTracker;
      const isHostActivelyRestarting = state.pendingRestart?.phase === 'restarting' || state.status === 'installing';

      if (state.pendingRestart?.phase === 'restarting' && restartTracker?.status !== 'restarting') {
        const startedAt = state.pendingRestart.restartingStartedAt || nowMs;
        restartTracker = {
          fromVersion: state.currentVersion,
          targetVersion: state.pendingRestart.targetVersion,
          startedAt,
          deadlineAt: Math.max(startedAt, nowMs) + HOST_UPDATE_RESTART_TIMEOUT_MS,
          status: 'restarting',
        };
      } else if (restartTracker && !isHostActivelyRestarting) {
        // Host aborted/rolled back the delayed relaunch (e.g. install error or fell back to draining).
        restartTracker = null;
        if (state.lastOutcome?.kind === 'failed' || state.status === 'error') {
          result = {
            clearedAbortedRestart: {
              errorCode: state.lastOutcome?.errorCode ?? state.errorCode ?? 'UPDATE_INSTALL_FAILED',
            },
          };
        } else {
          result = { clearedAbortedRestart: {} };
        }
      }

      return {
        byHost: {
          ...prev.byHost,
          [hostId]: {
            ...current,
            state,
            loading: false,
            checking: state.status === 'checking',
            installing: isHostActivelyRestarting,
            lastErrorCode: state.errorCode ?? null,
            restartTracker,
          },
        },
      };
    });
    return result;
  },

  setFlags(hostId, patch) {
    set((prev) => {
      const current = getEntry(prev.byHost, hostId);
      return {
        byHost: {
          ...prev.byHost,
          [hostId]: { ...current, ...patch },
        },
      };
    });
  },

  armRestartTracker(hostId, info, nowMs = Date.now()) {
    const startedAt = info.startedAt && info.startedAt > 0 ? info.startedAt : nowMs;
    const deadlineAt = Math.max(startedAt, nowMs) + HOST_UPDATE_RESTART_TIMEOUT_MS;
    set((prev) => {
      const current = getEntry(prev.byHost, hostId);
      return {
        byHost: {
          ...prev.byHost,
          [hostId]: {
            ...current,
            installing: true,
            lastErrorCode: null,
            restartTracker: {
              fromVersion: info.fromVersion,
              targetVersion: info.targetVersion,
              startedAt,
              deadlineAt,
              status: 'restarting',
            },
          },
        },
      };
    });
  },

  clearRestartTracker(hostId) {
    set((prev) => {
      const current = prev.byHost[hostId];
      if (!current?.restartTracker) return prev;
      return {
        byHost: {
          ...prev.byHost,
          [hostId]: { ...current, installing: false, restartTracker: null },
        },
      };
    });
  },

  checkTimeouts(nowMs = Date.now()) {
    const timedOut: string[] = [];
    const currentByHost = get().byHost;
    for (const [hostId, entry] of Object.entries(currentByHost)) {
      if (entry.restartTracker?.status === 'restarting' && nowMs >= entry.restartTracker.deadlineAt) {
        timedOut.push(hostId);
      }
    }
    if (timedOut.length === 0) return [];
    set((prev) => {
      const nextByHost = { ...prev.byHost };
      for (const hostId of timedOut) {
        const entry = nextByHost[hostId];
        if (!entry?.restartTracker) continue;
        nextByHost[hostId] = {
          ...entry,
          installing: false,
          restartTracker: {
            ...entry.restartTracker,
            status: 'timed_out',
          },
        };
      }
      return { byHost: nextByHost };
    });
    return timedOut;
  },

  reconcileReconnectVersion(hostId, observedVersion) {
    const cleanVersion = observedVersion?.trim();
    const entry = get().byHost[hostId];
    const tracker = entry?.restartTracker;
    if (!tracker || !cleanVersion) {
      return { outcome: 'none' };
    }
    const advanced =
      compareRemoteVersion(cleanVersion, tracker.targetVersion) >= 0 ||
      compareRemoteVersion(cleanVersion, tracker.fromVersion) > 0;
    set((prev) => {
      const current = prev.byHost[hostId];
      if (!current) return prev;
      return {
        byHost: {
          ...prev.byHost,
          [hostId]: {
            ...current,
            installing: false,
            restartTracker: null,
          },
        },
      };
    });
    if (advanced) {
      return {
        outcome: 'succeeded',
        fromVersion: tracker.fromVersion,
        newVersion: cleanVersion,
        targetVersion: tracker.targetVersion,
      };
    }
    return {
      outcome: 'unchanged',
      fromVersion: tracker.fromVersion,
      targetVersion: tracker.targetVersion,
    };
  },

  resetHost(hostId) {
    set((prev) => {
      if (!(hostId in prev.byHost)) return prev;
      const next = { ...prev.byHost };
      delete next[hostId];
      return { byHost: next };
    });
  },

  resetAll() {
    set({ byHost: {} });
  },
}));
