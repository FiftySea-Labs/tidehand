import { create } from 'zustand';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectFileReadResult,
} from './projectClient';

export type ProjectStudioHandoffIntentInput =
  | { kind: 'ask_ai'; prompt: string }
  | { kind: 'select_conversation'; conv: MobileProjectConversationSummary }
  | { kind: 'open_folder'; relDir: string }
  | { kind: 'entry_relocated'; oldRelPath: string; newRelPath: string }
  | { kind: 'entry_deleted'; relPath: string };

export type ProjectStudioHandoffIntent = ProjectStudioHandoffIntentInput & { seq: number };

export interface ProjectStudioCachedFile {
  file: MobileProjectFileReadResult;
  offline: boolean;
  relatedConvs: MobileProjectConversationSummary[];
  backlinks: MobileProjectBacklinkEntry[];
}

export interface ProjectStudioScopeBucket {
  scopeKey: string;
  refCount: number;
  detail: MobileProjectDetail | null;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeRelPath: string | null;
  filesByRelPath: Record<string, ProjectStudioCachedFile>;
  pendingIntent: ProjectStudioHandoffIntent | null;
  refreshDirSeq: number;
}

interface ProjectStudioStoreState {
  buckets: Record<string, ProjectStudioScopeBucket>;
  activeScopeKey: string | null;
  acquireScope: (scopeKey: string) => void;
  releaseScope: (scopeKey: string) => void;
  purgeOtherScopes: (keepScopeKey: string) => void;
  clearScope: (scopeKey: string) => void;
  clearAll: () => void;
  setDetail: (scopeKey: string, detail: MobileProjectDetail | null) => void;
  setActiveEntity: (scopeKey: string, entity: { kind: 'bot' | 'group'; id: string } | null) => void;
  setActiveRelPath: (scopeKey: string, relPath: string | null) => void;
  cacheFile: (scopeKey: string, entry: ProjectStudioCachedFile) => void;
  removeCachedFile: (scopeKey: string, relPath: string) => void;
  emitIntent: (scopeKey: string, intent: ProjectStudioHandoffIntentInput) => void;
  consumeIntent: (scopeKey: string, seq: number) => void;
  bumpRefreshDir: (scopeKey: string) => void;
}

let intentSeqCounter = 0;

function createBucket(scopeKey: string): ProjectStudioScopeBucket {
  return {
    scopeKey,
    refCount: 0,
    detail: null,
    activeEntity: null,
    activeRelPath: null,
    filesByRelPath: {},
    pendingIntent: null,
    refreshDirSeq: 0,
  };
}

/**
 * Scope-fenced bridge store shared between `/projects/[projectId]` and the phone
 * immersive `/projects/[projectId]/file` native stack screen.
 *
 * Every bucket is strictly keyed by `[demoMode, hostId, principalId, aclVersion, projectId]`
 * and purged synchronously on host/ACL transitions or when all screens for a scope unmount,
 * preventing any cross-host or cross-ACL data leakage.
 */
export const useProjectStudioStore = create<ProjectStudioStoreState>((set) => ({
  buckets: {},
  activeScopeKey: null,

  acquireScope: (scopeKey) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      // Purge any inactive stale buckets from different scopes immediately.
      const nextBuckets: Record<string, ProjectStudioScopeBucket> = {};
      for (const [key, bucket] of Object.entries(state.buckets)) {
        if (key === scopeKey || bucket.refCount > 0) {
          nextBuckets[key] = bucket;
        }
      }
      nextBuckets[scopeKey] = {
        ...existing,
        refCount: existing.refCount + 1,
      };
      return { buckets: nextBuckets, activeScopeKey: scopeKey };
    }),

  releaseScope: (scopeKey) =>
    set((state) => {
      const existing = state.buckets[scopeKey];
      if (!existing) return state;
      const nextCount = Math.max(0, existing.refCount - 1);
      if (nextCount === 0) {
        const nextBuckets = { ...state.buckets };
        delete nextBuckets[scopeKey];
        return {
          buckets: nextBuckets,
          activeScopeKey: state.activeScopeKey === scopeKey ? null : state.activeScopeKey,
        };
      }
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, refCount: nextCount },
        },
      };
    }),

  purgeOtherScopes: (keepScopeKey) =>
    set((state) => {
      const keep = state.buckets[keepScopeKey];
      return {
        buckets: keep ? { [keepScopeKey]: keep } : {},
        activeScopeKey: keep ? keepScopeKey : null,
      };
    }),

  clearScope: (scopeKey) =>
    set((state) => {
      if (!state.buckets[scopeKey]) return state;
      const nextBuckets = { ...state.buckets };
      delete nextBuckets[scopeKey];
      return {
        buckets: nextBuckets,
        activeScopeKey: state.activeScopeKey === scopeKey ? null : state.activeScopeKey,
      };
    }),

  clearAll: () => set({ buckets: {}, activeScopeKey: null }),

  setDetail: (scopeKey, detail) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, detail },
        },
      };
    }),

  setActiveEntity: (scopeKey, activeEntity) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, activeEntity },
        },
      };
    }),

  setActiveRelPath: (scopeKey, activeRelPath) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      if (existing.activeRelPath === activeRelPath) return state;
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, activeRelPath },
        },
      };
    }),

  cacheFile: (scopeKey, entry) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: {
            ...existing,
            filesByRelPath: {
              ...existing.filesByRelPath,
              [entry.file.relPath]: entry,
            },
          },
        },
      };
    }),

  removeCachedFile: (scopeKey, relPath) =>
    set((state) => {
      const existing = state.buckets[scopeKey];
      if (!existing?.filesByRelPath[relPath]) return state;
      const nextFiles = { ...existing.filesByRelPath };
      delete nextFiles[relPath];
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: {
            ...existing,
            filesByRelPath: nextFiles,
            activeRelPath: existing.activeRelPath === relPath ? null : existing.activeRelPath,
          },
        },
      };
    }),

  emitIntent: (scopeKey, intent) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      const seq = ++intentSeqCounter;
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: {
            ...existing,
            pendingIntent: { ...intent, seq } as ProjectStudioHandoffIntent,
          },
        },
      };
    }),

  consumeIntent: (scopeKey, seq) =>
    set((state) => {
      const existing = state.buckets[scopeKey];
      if (!existing?.pendingIntent || existing.pendingIntent.seq !== seq) return state;
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, pendingIntent: null },
        },
      };
    }),

  bumpRefreshDir: (scopeKey) =>
    set((state) => {
      const existing = state.buckets[scopeKey] ?? createBucket(scopeKey);
      return {
        buckets: {
          ...state.buckets,
          [scopeKey]: { ...existing, refreshDirSeq: existing.refreshDirSeq + 1 },
        },
      };
    }),
}));

export function buildProjectStudioScopeKey(params: {
  demoMode: boolean;
  hostId?: string;
  principalId?: string;
  aclVersion?: number;
  projectId?: string;
}): string {
  return JSON.stringify([
    params.demoMode,
    params.hostId ?? 'default',
    params.principalId ?? 'owner',
    params.aclVersion ?? 0,
    params.projectId ?? '',
  ]);
}
