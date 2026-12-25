import { HostError, type Data, type Store } from '../../shared/host';
import { STORE_TABLES as T } from '../../shared/store-tables';
import { queryControlActions } from '../storage/indexed-queries';
import { text, version } from './common';
import {
  effectiveStatus,
  effectiveTier,
  localDateString,
  type Memory,
  type MemoryChangeActor,
  type MemoryChangeOp,
  type MemoryOverflowNotice,
  type MemoryRevision,
  type MemoryStatus,
} from './memory-model';
import { planEssentialOverflow } from './memory-overflow';

export interface MemoryOptOutReaddGuardHooks {
  matches?(
    botId: string,
    candidateText: string,
    nowMs?: number,
    sourceRefs?: readonly string[],
    ownerPrincipalId?: string,
  ): unknown;
  record?(
    botId: string,
    sourceMemoryId: string,
    rawText: string,
    reason: 'user_delete' | 'user_revoke' | 'user_reject' | 'candidate_reject',
    nowMs: number,
    sourceMessageIds?: readonly string[],
    ownerPrincipalId?: string,
  ): void;
  clearMatching?(botId: string, rawText: string, nowMs?: number, ownerPrincipalId?: string): void;
}

export interface MemoryOptOutDeps {
  store: Store;
  clock: () => number;
  assertBotActive: (botId: string) => void;
  getMemory: (botId: string, memoryId: string) => Memory;
  activeEssentialRows: (botId: string, ownerPrincipalId?: string) => Memory[];
  applyOverflowVictims: (victims: readonly Memory[], nowMs: number, nextEpoch: number) => MemoryOverflowNotice[];
  currentEpoch: (botId: string) => number;
  saveRevision: (
    row: Memory,
    change: { op: MemoryChangeOp; actor: MemoryChangeActor; before?: Memory; nowMs?: number },
  ) => Memory;
  getReaddGuardHooks: () => MemoryOptOutReaddGuardHooks | undefined;
}

/**
 * Marks linked `save_memory` control actions undone using the indexed `botId` query
 * and emits a `control_actions` scope invalidation so inline chat receipts update live.
 */
export function markLinkedMemoryControlActionsUndone(
  store: Store,
  botId: string,
  memoryId: string,
  nowMs: number,
  specificActionId?: string,
): number {
  const actions = queryControlActions(store, { botId });
  let updatedCount = 0;
  for (const act of actions) {
    if (act.undone || act.kind !== 'save_memory') continue;
    if (specificActionId ? act.id !== specificActionId : act.targetId !== memoryId) continue;
    store.put(T.control_actions, {
      ...act,
      undone: true,
      undoneAt: nowMs,
      version: (act.version ?? 1) + 1,
    });
    updatedCount += 1;
  }
  if (updatedCount > 0) {
    const emit = () => store.emitScopeChange?.('control_actions', false);
    if (typeof store.afterCommit === 'function') {
      store.afterCommit(emit);
    } else {
      emit();
    }
  }
  return updatedCount;
}

export function dismissMemoryOp(deps: MemoryOptOutDeps, input: Data): Memory {
  return deps.store.transaction(() => {
    const nowMs = deps.clock();
    const botId = text(input.botId, 'botId', 200);
    deps.assertBotActive(botId);
    const row = deps.getMemory(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
    version(row, input.expectedVersion);
    if (effectiveStatus(row) === 'retired' && row.retiredReason === 'rejected_by_user') {
      return row;
    }
    const saved = deps.saveRevision(
      {
        ...row,
        status: 'retired',
        enabled: false,
        pinned: undefined,
        pinnedAt: undefined,
        lastAutoUpdate: undefined,
        retiredAt: nowMs,
        retiredReason: 'rejected_by_user',
        retiredNote: undefined,
        version: row.version + 1,
        updatedAt: nowMs,
      },
      { op: 'retired', actor: 'user', before: row, nowMs },
    );
    deps
      .getReaddGuardHooks()
      ?.record?.(botId, row.id, row.text, 'user_reject', nowMs, row.sourceRefs, row.ownerPrincipalId);
    markLinkedMemoryControlActionsUndone(deps.store, botId, row.id, nowMs);
    return saved;
  });
}

export function revertAutoUpdateOp(
  deps: MemoryOptOutDeps,
  input: Data,
): Memory & { overflowed?: MemoryOverflowNotice[] } {
  return deps.store.transaction(() => {
    const nowMs = deps.clock();
    const localToday = localDateString(nowMs);
    const botId = text(input.botId, 'botId', 200);
    deps.assertBotActive(botId);
    const row = deps.getMemory(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
    version(row, input.expectedVersion);
    const autoMeta = row.lastAutoUpdate;
    if (!autoMeta) {
      throw new HostError('MEMORY_NOT_AUTO_UPDATED', { id: row.id });
    }
    const prevRevision = deps.store.get<MemoryRevision>(T.memory_revisions, `${row.id}:${autoMeta.previousVersion}`);
    const restoredText = prevRevision?.text ?? autoMeta.previousText;
    const restoredStatus: MemoryStatus = prevRevision ? effectiveStatus(prevRevision) : 'active';
    let restoredTier = effectiveTier({ tier: prevRevision?.tier ?? row.tier });
    let restoredPinned = prevRevision?.pinned === true && restoredStatus === 'active' && restoredTier === 'essential';
    let overflowed: MemoryOverflowNotice[] = [];

    if (restoredStatus === 'active' && restoredTier === 'essential') {
      const plan = planEssentialOverflow({
        existingActiveEssentials: deps.activeEssentialRows(botId, row.ownerPrincipalId),
        incoming: { id: row.id, text: restoredText, pinned: restoredPinned },
        localToday,
      });
      if (plan.pinnedCapExceeded) restoredPinned = false;
      if (plan.incomingFitsEssential) {
        if (plan.victims.length > 0) {
          overflowed = deps.applyOverflowVictims(plan.victims, nowMs, deps.currentEpoch(botId) + 1);
        }
      } else {
        restoredTier = 'searchable';
        restoredPinned = false;
      }
    }

    const rejectedText = row.text;
    const rejectedSources = row.sourceRefs;
    const saved = deps.saveRevision(
      {
        ...row,
        version: row.version + 1,
        text: restoredText,
        tier: restoredTier,
        status: restoredStatus,
        enabled: restoredStatus === 'active',
        pinned: restoredPinned ? true : undefined,
        pinnedAt: restoredPinned ? (prevRevision?.pinnedAt ?? nowMs) : undefined,
        until: prevRevision?.until,
        sourceRefs: prevRevision?.sourceRefs ?? row.sourceRefs,
        lastAutoUpdate: undefined,
        updatedAt: nowMs,
      },
      { op: 'restored', actor: 'user', before: row, nowMs },
    );
    if (rejectedText && rejectedText.trim() !== restoredText.trim()) {
      deps
        .getReaddGuardHooks()
        ?.record?.(botId, row.id, rejectedText, 'user_reject', nowMs, rejectedSources, row.ownerPrincipalId);
    }
    markLinkedMemoryControlActionsUndone(deps.store, botId, row.id, nowMs, autoMeta.controlActionId);
    return overflowed.length > 0 ? { ...saved, overflowed } : saved;
  });
}

export function ackAutoUpdateOp(deps: MemoryOptOutDeps, input: Data): Memory {
  return deps.store.transaction(() => {
    const botId = text(input.botId, 'botId', 200);
    deps.assertBotActive(botId);
    const row = deps.getMemory(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
    version(row, input.expectedVersion);
    if (!row.lastAutoUpdate || row.lastAutoUpdate.acknowledged === true) return row;
    const updated: Memory = {
      ...row,
      lastAutoUpdate: { ...row.lastAutoUpdate, acknowledged: true },
      version: row.version + 1,
    };
    deps.store.put<Memory>(T.memories, updated);
    return updated;
  });
}

export function undoDirectMemorySaveOp(
  deps: MemoryOptOutDeps,
  botId: string,
  memoryId: string,
  expectedVersion: number,
  beforeSnapshot?: Data,
): Memory {
  return deps.store.transaction(() => {
    const nowMs = deps.clock();
    const localToday = localDateString(nowMs);
    deps.assertBotActive(botId);
    const row = deps.getMemory(botId, text(memoryId, 'memoryId', 200));
    version(row, expectedVersion);
    if (beforeSnapshot && typeof beforeSnapshot.version === 'number') {
      const prevRevision = deps.store.get<MemoryRevision>(T.memory_revisions, `${row.id}:${beforeSnapshot.version}`);
      const restoredText =
        prevRevision?.text ?? (typeof beforeSnapshot.text === 'string' ? beforeSnapshot.text : row.text);
      const restoredEnabled =
        prevRevision?.enabled ?? (typeof beforeSnapshot.enabled === 'boolean' ? beforeSnapshot.enabled : true);
      const restoredStatus: MemoryStatus = prevRevision
        ? effectiveStatus(prevRevision)
        : restoredEnabled
          ? 'active'
          : 'paused';
      let restoredTier = effectiveTier({
        tier:
          prevRevision?.tier ??
          (beforeSnapshot.tier === 'essential' || beforeSnapshot.tier === 'searchable'
            ? beforeSnapshot.tier
            : row.tier),
      });
      if (restoredStatus === 'active' && restoredTier === 'essential') {
        const plan = planEssentialOverflow({
          existingActiveEssentials: deps.activeEssentialRows(botId, row.ownerPrincipalId),
          incoming: { id: row.id, text: restoredText, pinned: false },
          localToday,
        });
        if (plan.incomingFitsEssential) {
          if (plan.victims.length > 0) {
            deps.applyOverflowVictims(plan.victims, nowMs, deps.currentEpoch(botId) + 1);
          }
        } else {
          restoredTier = 'searchable';
        }
      }
      const rejectedNewText = row.text;
      const rejectedSources = row.sourceRefs;
      const restored = deps.saveRevision(
        {
          ...row,
          version: row.version + 1,
          text: restoredText,
          tier: restoredTier,
          status: restoredStatus,
          enabled: restoredStatus === 'active',
          sourceRefs: prevRevision?.sourceRefs ?? row.sourceRefs,
          lastAutoUpdate: undefined,
          updatedAt: nowMs,
        },
        { op: 'restored', actor: 'user', before: row, nowMs },
      );
      if (rejectedNewText && rejectedNewText.trim() !== restoredText.trim()) {
        deps
          .getReaddGuardHooks()
          ?.record?.(botId, row.id, rejectedNewText, 'user_reject', nowMs, rejectedSources, row.ownerPrincipalId);
      }
      return restored;
    }
    if (effectiveStatus(row) !== 'active') return row;
    const dismissed = deps.saveRevision(
      {
        ...row,
        status: 'retired',
        enabled: false,
        pinned: undefined,
        pinnedAt: undefined,
        lastAutoUpdate: undefined,
        retiredAt: nowMs,
        retiredReason: 'rejected_by_user',
        version: row.version + 1,
        updatedAt: nowMs,
      },
      { op: 'retired', actor: 'user', before: row, nowMs },
    );
    deps
      .getReaddGuardHooks()
      ?.record?.(botId, row.id, row.text, 'user_reject', nowMs, row.sourceRefs, row.ownerPrincipalId);
    return dismissed;
  });
}
