import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { Bots } from './bots';
import { bool, digest, id, integer, lookupText, optionalText, read, text, version } from './common';
import {
  buildMemberScopedMemoryBudget,
  buildVisibilityUpdatedMemory,
  byteLengthOfMemories,
  byteLengthOfText,
  cleanLocalDate,
  containsSecretCredential,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  effectiveStatus,
  effectiveTier,
  findActiveDuplicateMemory,
  GLOBAL_USER_PROFILE_MAX_BYTES,
  GLOBAL_USER_PROFILE_TABLE,
  isActiveEssentialForOwner,
  isCandidateExpired,
  isMemoryExpired,
  localDateString,
  MAX_SINGLE_ESSENTIAL_BYTES,
  MAX_SINGLE_MEMORY_TEXT_CHARS,
  MEMORY_CHANGE_LOG_MAX_PER_BOT,
  MEMORY_CHANGE_LOG_TABLE,
  normalizeMemoryRecord,
  normalizeTier,
  PINNED_MEMORY_CAP_BYTES,
  resolveMemoryOwnerFromInput,
  type Candidate,
  type GlobalUserProfileRecord,
  type Memory,
  type MemoryChangeActor,
  type MemoryChangeLogEntry,
  type MemoryChangeOp,
  type MemoryCurationBatchPublicView,
  type MemoryOverflowNotice,
  type MemoryRevision,
  type MemoryStatus,
  type MemoryWriteResult,
} from './memory-model';
import { hasSimilarActiveOrPendingMemory, saveAutoSettledMemory } from './memory-candidate-helpers';
import { planEssentialOverflow } from './memory-overflow';
import { getBotMemoryWithStatus, listEffectiveBotMemoriesPage, searchEffectiveBotMemories } from './memory-retrieval';

export {
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  GLOBAL_USER_PROFILE_MAX_BYTES,
  GLOBAL_USER_PROFILE_TABLE,
  PINNED_MEMORY_CAP_BYTES,
  type Candidate,
  type GlobalUserProfileRecord,
  type Memory,
  type MemoryWriteResult,
};

import {
  GLOBAL_USER_PROFILE_ID,
  normalizeOwnerProfileDisplayName,
  probeLocalUserDisplayName,
  syncOwnerPrincipalDisplayName,
} from './user-profile';

type Epoch = Item & { value: number };

export interface MemoryReaddGuardHooks {
  matches?(botId: string, candidateText: string, nowMs?: number): unknown;
  record?(
    botId: string,
    sourceMemoryId: string,
    rawText: string,
    reason: 'user_delete' | 'user_revoke' | 'candidate_reject',
    nowMs: number,
  ): void;
  clearMatching?(botId: string, rawText: string, nowMs?: number): void;
}

export function createMemory(
  store: Store,
  getBots: () => Bots,
  options?: {
    now?: () => number;
  },
) {
  const clock = () => options?.now?.() ?? Date.now();
  let latestUndoableBatchReader: ((botId: string) => MemoryCurationBatchPublicView | null) | undefined;
  let readdGuardHooks: MemoryReaddGuardHooks | undefined;

  function get(botId: string, memoryId: string): Memory {
    const result = read<Memory>(store, STORE_TABLES.memories, memoryId, 'MEMORY_NOT_FOUND');
    if (botId !== result.botId) throw new HostError('MEMORY_NOT_FOUND');
    return normalizeMemoryRecord(result);
  }

  function refs(botId: string, value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 60) throw new HostError('INVALID_FIELD', { field: 'sourceRefs' });
    const items = [...new Set(value.map((source) => text(source, 'sourceRefs', 200)))];
    if (
      items.some(
        (source) =>
          store.get('messages', source)?.botId !== botId && store.get('bot_sessions', source)?.botId !== botId,
      )
    )
      throw new HostError('MEMORY_SOURCE_NOT_FOUND');
    return items;
  }

  function currentEpoch(botId: string): number {
    return store.get<Epoch>('memory_epochs', botId)?.value ?? 0;
  }

  function bump(botId: string): number {
    const next = currentEpoch(botId) + 1;
    store.put<Epoch>('memory_epochs', { id: botId, value: next });
    return next;
  }

  function appendChangeLog(params: {
    botId: string;
    epoch: number;
    memoryId: string;
    op: MemoryChangeOp;
    actor: MemoryChangeActor;
    batchId?: string;
    before?: Memory;
    after?: Memory;
    nowMs: number;
  }): void {
    const entry: MemoryChangeLogEntry = {
      id: `${params.botId}:${params.epoch}:${id().slice(0, 8)}`,
      botId: params.botId,
      epoch: params.epoch,
      memoryId: params.memoryId,
      op: params.op,
      actor: params.actor,
      ...(params.batchId ? { batchId: params.batchId } : {}),
      ...(params.before
        ? { beforeTier: effectiveTier(params.before), beforeActive: effectiveStatus(params.before) === 'active' }
        : {}),
      ...(params.after
        ? {
            afterTier: effectiveTier(params.after),
            afterActive: effectiveStatus(params.after) === 'active',
            textPreview: params.after.text.slice(0, 500),
            ...(params.after.until ? { until: params.after.until } : {}),
            ...(params.after.pinned ? { pinned: true } : {}),
          }
        : {}),
      createdAt: params.nowMs,
    };
    store.put<MemoryChangeLogEntry>(MEMORY_CHANGE_LOG_TABLE, entry);

    // Keep bounded per-BOT change log ring buffer so storage never grows unbounded.
    const botLogs = store
      .list<MemoryChangeLogEntry>(MEMORY_CHANGE_LOG_TABLE)
      .filter((row) => row.botId === params.botId)
      .sort((a, b) => a.epoch - b.epoch || a.createdAt - b.createdAt);
    if (botLogs.length > MEMORY_CHANGE_LOG_MAX_PER_BOT) {
      const excess = botLogs.length - MEMORY_CHANGE_LOG_MAX_PER_BOT;
      for (const old of botLogs.slice(0, excess)) {
        store.remove(MEMORY_CHANGE_LOG_TABLE, old.id);
      }
    }
  }

  function snapshot(botId: string, nowMs = clock()) {
    const localToday = localDateString(nowMs);
    const allForBot = store
      .list<Memory>('memories')
      .filter((row) => row.botId === botId)
      .map(normalizeMemoryRecord);

    const active = allForBot
      .filter((row) => effectiveStatus(row) === 'active')
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    const essentialItems = active.filter((row) => effectiveTier(row) === 'essential');
    const effectiveEssentialItems = essentialItems.filter((row) => !isMemoryExpired(row, localToday));
    const pinnedItems = essentialItems.filter((row) => row.pinned === true);
    const expiredActiveCount = active.filter((row) => isMemoryExpired(row, localToday)).length;
    const retiredCount = allForBot.filter((row) => effectiveStatus(row) === 'retired').length;
    const searchableCount = active.length - essentialItems.length;

    return {
      epoch: currentEpoch(botId),
      items: active,
      essentialItems: effectiveEssentialItems,
      allEssentialItems: essentialItems,
      essentialBytes: byteLengthOfMemories(essentialItems),
      essentialLimit: ESSENTIAL_MEMORY_BUDGET_BYTES,
      pinnedBytes: byteLengthOfMemories(pinnedItems),
      pinnedLimit: PINNED_MEMORY_CAP_BYTES,
      pinnedCount: pinnedItems.length,
      expiredActiveCount,
      retiredCount,
      searchableCount,
    };
  }

  function saveRevision(
    row: Memory,
    change?: {
      op: MemoryChangeOp;
      actor: MemoryChangeActor;
      before?: Memory;
      batchId?: string;
      nowMs?: number;
      skipEpochBump?: boolean;
      overrideEpoch?: number;
    },
  ): Memory {
    const normalized = normalizeMemoryRecord(row);
    store.put<MemoryRevision>('memory_revisions', {
      ...normalized,
      id: `${normalized.id}:${normalized.version}`,
      memoryId: normalized.id,
    });
    store.put<Memory>('memories', normalized);
    const epoch =
      change?.overrideEpoch ?? (change?.skipEpochBump ? currentEpoch(normalized.botId) : bump(normalized.botId));
    if (change) {
      appendChangeLog({
        botId: normalized.botId,
        epoch,
        memoryId: normalized.id,
        op: change.op,
        actor: change.actor,
        batchId: change.batchId,
        before: change.before,
        after: normalized,
        nowMs: change.nowMs ?? normalized.updatedAt,
      });
    }
    return normalized;
  }

  function activeEssentialRows(botId: string, ownerPrincipalId?: string): Memory[] {
    return store
      .list<Memory>('memories')
      .filter((r) => isActiveEssentialForOwner(r, botId, ownerPrincipalId))
      .map(normalizeMemoryRecord);
  }

  function applyOverflowVictims(victims: readonly Memory[], nowMs: number, nextEpoch: number): MemoryOverflowNotice[] {
    const notices: MemoryOverflowNotice[] = [];
    for (const victim of victims) {
      const updated = saveRevision(
        {
          ...victim,
          tier: 'searchable',
          demoteReason: 'overflow',
          lastDemotedAt: nowMs,
          version: victim.version + 1,
          updatedAt: nowMs,
        },
        {
          op: 'tier_changed',
          actor: 'overflow',
          before: victim,
          nowMs,
          skipEpochBump: true,
          overrideEpoch: nextEpoch,
        },
      );
      notices.push({
        id: updated.id,
        textPreview: updated.text.slice(0, 120),
        ...(updated.until ? { until: updated.until } : {}),
      });
    }
    return notices;
  }

  /**
   * Internal mutation entrypoint used by `memory-curation.ts` inside an active store transaction.
   */
  function applyCurationMutation(
    nextRow: Memory,
    meta: { op: MemoryChangeOp; actor: MemoryChangeActor; batchId: string; nowMs: number },
  ): Memory {
    const before = store.get<Memory>('memories', nextRow.id);
    return saveRevision(nextRow, {
      op: meta.op,
      actor: meta.actor,
      before: before ? normalizeMemoryRecord(before) : undefined,
      batchId: meta.batchId,
      nowMs: meta.nowMs,
    });
  }

  function save(
    input: Data,
    adoptedRefs?: string[],
    options?: {
      forceEnabled?: boolean;
      userEdited?: boolean;
      actor?: MemoryChangeActor;
    },
  ): MemoryWriteResult {
    return store.transaction(() => {
      const nowMs = clock();
      const localToday = localDateString(nowMs);
      const botId = text(input.botId, 'botId', 200);
      getBots().active(botId);
      const memoryId = optionalText(input.id, 'memoryId', 200);
      const previous = memoryId ? get(botId, memoryId) : undefined;
      if (previous) version(previous, input.expectedVersion);

      const sourceRefs =
        adoptedRefs ?? (input.sourceRefs === undefined ? (previous?.sourceRefs ?? []) : refs(botId, input.sourceRefs));
      const body = text(input.text, 'text', MAX_SINGLE_MEMORY_TEXT_CHARS);
      const status: MemoryStatus =
        options?.forceEnabled === true ? 'active' : previous ? effectiveStatus(previous) : 'active';
      const enabled = status === 'active';

      const requestedPinned = Object.hasOwn(input, 'pinned') ? bool(input.pinned, 'pinned') : previous?.pinned === true;
      let tier = Object.hasOwn(input, 'tier') ? normalizeTier(input.tier) : effectiveTier(previous ?? {});
      if (requestedPinned && enabled) {
        tier = 'essential';
      }

      const ownerMeta = resolveMemoryOwnerFromInput(input, previous);
      const nextUntil = Object.hasOwn(input, 'until') ? cleanLocalDate(input.until) : previous?.until;
      let overflowed: MemoryOverflowNotice[] = [];

      if (enabled && tier === 'essential') {
        const bodyBytes = byteLengthOfText(body);
        if (requestedPinned) {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, ownerMeta.ownerPrincipalId),
            incoming: { id: previous?.id, text: body, pinned: true },
            localToday,
          });
          if (plan.pinnedCapExceeded) {
            throw new HostError('PINNED_BUDGET_EXCEEDED', {
              usedBytes: plan.pinnedBytesAfter,
              maxBytes: plan.pinnedCapBytes,
            });
          }
          if (plan.victims.length > 0) {
            overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
          }
        } else if (bodyBytes > MAX_SINGLE_ESSENTIAL_BYTES && bodyBytes > ESSENTIAL_MEMORY_BUDGET_BYTES) {
          // Single entry larger than total essential budget falls back cleanly to searchable.
          tier = 'searchable';
        } else {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, ownerMeta.ownerPrincipalId),
            incoming: { id: previous?.id, text: body, pinned: false },
            localToday,
          });
          if (plan.incomingFitsEssential) {
            if (plan.victims.length > 0) {
              overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
            }
          } else {
            // Never fail a write due to budget; fall back cleanly to searchable if a single >2 KB item cannot fit.
            tier = 'searchable';
          }
        }
      }

      const userEdited = options?.userEdited === true ? true : previous?.userEdited;
      const actor: MemoryChangeActor = options?.actor ?? (options?.userEdited ? 'user' : 'bot');
      const saved = saveRevision(
        {
          ...(previous ?? {}),
          id: previous?.id ?? id(),
          version: (previous?.version ?? 0) + 1,
          botId,
          text: body,
          tier,
          status,
          enabled,
          ...ownerMeta,
          ...(userEdited ? { userEdited: true } : {}),
          ...(requestedPinned && enabled && tier === 'essential'
            ? { pinned: true, pinnedAt: previous?.pinnedAt ?? nowMs }
            : { pinned: undefined, pinnedAt: undefined }),
          ...(nextUntil ? { until: nextUntil } : { until: undefined }),
          ...(tier === 'essential' ? { demoteReason: undefined, lastDemotedAt: undefined } : {}),
          sourceRefs,
          createdAt: previous?.createdAt ?? nowMs,
          updatedAt: nowMs,
        },
        {
          op: previous ? 'updated' : 'added',
          actor,
          before: previous,
          nowMs,
        },
      );

      if (actor === 'user') {
        readdGuardHooks?.clearMatching?.(botId, body, nowMs);
      }

      return overflowed.length > 0 ? { ...saved, overflowed } : saved;
    });
  }

  function previewSourceRemoval(botId: string, sourceIds: string[]): { memoryIds: string[]; candidateIds: string[] } {
    if (!sourceIds.length) return { memoryIds: [], candidateIds: [] };
    const removed = new Set(sourceIds);
    const references = (row: { botId: string; sourceRefs: string[] }) =>
      row.botId === botId && row.sourceRefs.some((ref) => removed.has(ref));
    return {
      memoryIds: store
        .list<Memory>('memories')
        .filter(references)
        .map((row) => row.id),
      candidateIds: store
        .list<Candidate>('memory_candidates')
        .filter((row) => row.status !== 'invalidated' && references(row))
        .map((row) => row.id),
    };
  }

  function invalidate(botId: string, sourceIds: string[]) {
    const removed = new Set(sourceIds);
    const nowMs = clock();
    let changed = false;
    const removedRows: Memory[] = [];
    const references = (row: { botId: string; sourceRefs: string[] }) =>
      row.botId === botId && row.sourceRefs.some((ref) => removed.has(ref));
    for (const row of store.list<Memory>('memories').filter(references)) {
      removedRows.push(normalizeMemoryRecord(row));
      store.remove('memories', row.id);
      changed = true;
    }
    for (const row of store.list<MemoryRevision>('memory_revisions').filter(references))
      store.remove('memory_revisions', row.id);
    for (const row of store.list<Candidate>('memory_candidates').filter(references)) {
      store.put<Candidate>('memory_candidates', { ...row, text: '', status: 'invalidated', version: row.version + 1 });
    }
    if (changed) {
      const epoch = bump(botId);
      for (const old of removedRows) {
        appendChangeLog({
          botId,
          epoch,
          memoryId: old.id,
          op: 'deleted',
          actor: 'source_invalidate',
          before: old,
          nowMs,
        });
      }
    }
  }

  const hasSimilarActiveOrPending = (botId: string, candidateText: string, nowMs = clock()): boolean =>
    hasSimilarActiveOrPendingMemory(store, botId, candidateText, nowMs);

  function propose(botId: string, reviewId: string, input: Data, allowed: readonly string[]) {
    const proposalText = text(input.text, 'text', MAX_SINGLE_MEMORY_TEXT_CHARS);
    if (containsSecretCredential(proposalText)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: 'text',
        reason: 'Memory must not contain API keys, tokens, or credentials.',
      });
    }
    const sourceRefs = refs(botId, input.sourceRefs);
    if (!sourceRefs.length || sourceRefs.some((source) => !allowed.includes(source)))
      throw new HostError('MEMORY_SOURCE_NOT_FOUND');
    const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
    const target = targetId ? get(botId, targetId) : undefined;
    const validUntil = input.until !== undefined ? cleanLocalDate(input.until) : undefined;
    const tier =
      input.tier !== undefined ? normalizeTier(input.tier, 'searchable') : target ? undefined : ('searchable' as const);
    const confidence: 'high' | 'medium' | undefined =
      input.confidence === 'high' || input.confidence === 'medium' ? input.confidence : undefined;
    const candidateId = digest([botId, proposalText, sourceRefs.sort(), target?.id, target?.version, validUntil]);
    return (
      store.get<Candidate>('memory_candidates', candidateId) ?? {
        id: candidateId,
        version: 1,
        botId,
        text: proposalText,
        sourceRefs,
        reviewId,
        status: 'pending' as const,
        targetMemoryId: target?.id,
        targetVersion: target?.version,
        ...(validUntil ? { until: validUntil } : {}),
        ...(tier ? { tier } : {}),
        ...(confidence ? { confidence } : {}),
        createdAt: clock(),
      }
    );
  }

  function candidate(input: Data) {
    const botId = text(input.botId, 'botId', 200);
    getBots().active(botId);
    const candidateId = text(input.candidateId ?? input.id, 'candidateId', 200);
    const item = read<Candidate>(store, STORE_TABLES.memory_candidates, candidateId, 'CANDIDATE_NOT_FOUND');
    if (item.botId !== botId) throw new HostError('CANDIDATE_NOT_FOUND');
    version(item, input.expectedVersion ?? input.expectedCandidateVersion);
    if (item.status !== 'pending') throw new HostError('CANDIDATE_RESOLVED');
    return item;
  }

  function searchEffective(botId: string, query: string, limit = 8, bounds?: { after?: string; before?: string }) {
    return searchEffectiveBotMemories(store, clock(), botId, query, limit, bounds);
  }

  function listEffectivePage(botId: string, cursor?: string, limit = 15) {
    return listEffectiveBotMemoriesPage(store, clock(), botId, cursor, limit);
  }

  function getUserProfile(): GlobalUserProfileRecord & {
    displayName: string;
    suggestedDisplayName?: string;
    bytes: number;
    maxBytes: number;
  } {
    const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
    const body = existing?.text ?? '';
    const displayName = typeof existing?.displayName === 'string' ? existing.displayName : '';
    const suggestedDisplayName = displayName ? undefined : probeLocalUserDisplayName();
    return {
      id: GLOBAL_USER_PROFILE_ID,
      version: existing?.version ?? 0,
      displayName,
      ...(suggestedDisplayName ? { suggestedDisplayName } : {}),
      text: body,
      updatedAt: existing?.updatedAt ?? 0,
      bytes: Buffer.byteLength(body, 'utf8'),
      maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
    };
  }

  function saveUserProfile(input: Data): GlobalUserProfileRecord & {
    displayName: string;
    suggestedDisplayName?: string;
    bytes: number;
    maxBytes: number;
  } {
    return store.transaction(() => {
      const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
      if (existing || input.expectedVersion !== undefined) {
        if (existing) version(existing, input.expectedVersion);
        else if (input.expectedVersion !== 0) {
          throw new HostError('VERSION_CONFLICT', { id: GLOBAL_USER_PROFILE_ID, version: 0 });
        }
      }
      const hasDisplayName = Object.hasOwn(input, 'displayName') && input.displayName !== undefined;
      const hasText = Object.hasOwn(input, 'text') && input.text !== undefined;
      if (!hasDisplayName && !hasText) {
        throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Expected displayName or text.' });
      }

      const nextDisplayName = hasDisplayName
        ? normalizeOwnerProfileDisplayName(input.displayName, 'displayName')
        : typeof existing?.displayName === 'string'
          ? existing.displayName
          : '';

      let nextText = existing?.text ?? '';
      if (hasText) {
        if (typeof input.text !== 'string') {
          throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Expected string.' });
        }
        nextText = input.text.trim();
        if (containsSecretCredential(nextText)) {
          throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
            field: 'text',
            reason: 'Global user profile must not contain API keys, tokens, or credentials.',
          });
        }
        const bytes = Buffer.byteLength(nextText, 'utf8');
        if (bytes > GLOBAL_USER_PROFILE_MAX_BYTES) {
          throw new HostError('USER_PROFILE_BUDGET_EXCEEDED', {
            bytes,
            maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
          });
        }
      }

      const ts = clock();
      const saved = store.put<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, {
        id: GLOBAL_USER_PROFILE_ID,
        version: (existing?.version ?? 0) + 1,
        displayName: nextDisplayName,
        text: nextText,
        updatedAt: ts,
      });
      if (hasDisplayName) {
        syncOwnerPrincipalDisplayName(store, nextDisplayName, ts);
      }
      const suggestedDisplayName = nextDisplayName ? undefined : probeLocalUserDisplayName();
      return {
        ...saved,
        displayName: nextDisplayName,
        ...(suggestedDisplayName ? { suggestedDisplayName } : {}),
        bytes: Buffer.byteLength(nextText, 'utf8'),
        maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
      };
    });
  }

  function restoreUserProfile(beforeSnapshot: Data, expectedVersion: number) {
    const payload: Data = { expectedVersion };
    if (Object.hasOwn(beforeSnapshot, 'displayName')) {
      payload.displayName = typeof beforeSnapshot.displayName === 'string' ? beforeSnapshot.displayName : '';
    }
    if (Object.hasOwn(beforeSnapshot, 'text') || !Object.hasOwn(beforeSnapshot, 'displayName')) {
      payload.text = typeof beforeSnapshot.text === 'string' ? beforeSnapshot.text : '';
    }
    return saveUserProfile(payload);
  }

  const handlers: Handlers = {
    'profile.get': () => getUserProfile(),
    'profile.save': (input) => saveUserProfile(input),
    'memory.get': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      return getBotMemoryWithStatus(store, botId, text(input.id ?? input.memoryId, 'memoryId', 200));
    },
    'memory.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      const query = optionalText(input.query, 'query', 200);
      const statusFilter = optionalText(input.statusFilter, 'statusFilter', 20);
      const rows = query ? lookupText<Memory>(store, 'memories', botId, query, 'text') : store.list<Memory>('memories');
      return rows
        .filter((row) => row.botId === botId)
        .map(normalizeMemoryRecord)
        .filter((row) => {
          const st = effectiveStatus(row);
          if (statusFilter === 'retired') return st === 'retired';
          if (statusFilter === 'paused') return st === 'paused';
          if (statusFilter === 'active') return st === 'active';
          if (statusFilter === 'all') return true;
          // Backward-compatible default: never expose `retired` rows unless explicitly requested.
          if (st === 'retired') return false;
          return input.includeInactive === true || st === 'active';
        })
        .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt)
        .slice(0, 200);
    },
    'memory.search': (input) => handlers['memory.list'](input),
    'memory.budget': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      const originPid =
        typeof (input.origin as { principalId?: unknown } | undefined)?.principalId === 'string'
          ? String((input.origin as { principalId: string }).principalId).trim()
          : '';
      const snap = snapshot(botId);
      if (originPid && originPid !== 'owner') {
        return buildMemberScopedMemoryBudget(snap, originPid);
      }
      const latestBatch = latestUndoableBatchReader?.(botId) ?? null;
      return {
        essentialBytes: snap.essentialBytes,
        essentialLimit: snap.essentialLimit,
        essentialCount: snap.allEssentialItems.length,
        pinnedBytes: snap.pinnedBytes,
        pinnedLimit: snap.pinnedLimit,
        pinnedCount: snap.pinnedCount,
        expiredActiveCount: snap.expiredActiveCount,
        retiredCount: snap.retiredCount,
        searchableCount: snap.searchableCount,
        totalActiveCount: snap.items.length,
        latestUndoableBatch: latestBatch,
      };
    },
    'memory.save': (input) => save(input, undefined, { userEdited: true, actor: 'user' }),
    'memory.setVisibility': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nowMs = clock();
        const next = buildVisibilityUpdatedMemory(row, input.visibility, nowMs);
        return saveRevision(next, { op: 'updated', actor: 'user', before: row, nowMs });
      }),
    'memory.setTier': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const localToday = localDateString(nowMs);
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nextTier = normalizeTier(input.tier);
        let overflowed: MemoryOverflowNotice[] = [];

        if (effectiveStatus(row) === 'active' && nextTier === 'essential') {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: row.text, pinned: false },
            localToday,
          });
          if (!plan.incomingFitsEssential) {
            // Only possible if a single legacy >2 KB entry exceeds remaining space after pinned cap.
            throw new HostError('MEMORY_SINGLE_ENTRY_TOO_LARGE', {
              bytes: byteLengthOfText(row.text),
              maxBytes: Math.max(0, ESSENTIAL_MEMORY_BUDGET_BYTES - plan.pinnedBytesAfter),
            });
          }
          if (plan.victims.length > 0) {
            overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
          }
        }

        const saved = saveRevision(
          {
            ...row,
            tier: nextTier,
            ...(nextTier === 'searchable'
              ? { pinned: undefined, pinnedAt: undefined, demoteReason: 'user', lastDemotedAt: nowMs }
              : { demoteReason: undefined, lastDemotedAt: undefined }),
            version: row.version + 1,
            updatedAt: nowMs,
          },
          { op: 'tier_changed', actor: 'user', before: row, nowMs },
        );
        return overflowed.length > 0 ? { ...saved, overflowed } : saved;
      }),
    'memory.setPinned': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const localToday = localDateString(nowMs);
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nextPinned = bool(input.pinned, 'pinned');
        let overflowed: MemoryOverflowNotice[] = [];

        if (nextPinned) {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: row.text, pinned: true },
            localToday,
          });
          if (plan.pinnedCapExceeded) {
            throw new HostError('PINNED_BUDGET_EXCEEDED', {
              usedBytes: plan.pinnedBytesAfter,
              maxBytes: plan.pinnedCapBytes,
            });
          }
          if (plan.victims.length > 0) {
            overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
          }
        }

        const saved = saveRevision(
          {
            ...row,
            ...(nextPinned
              ? {
                  tier: 'essential',
                  status: 'active',
                  enabled: true,
                  pinned: true,
                  pinnedAt: nowMs,
                  demoteReason: undefined,
                  lastDemotedAt: undefined,
                }
              : { pinned: undefined, pinnedAt: undefined }),
            version: row.version + 1,
            updatedAt: nowMs,
          },
          { op: 'pinned_changed', actor: 'user', before: row, nowMs },
        );
        return overflowed.length > 0 ? { ...saved, overflowed } : saved;
      }),
    'memory.setExpiry': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nextUntil = cleanLocalDate(input.until);
        return saveRevision(
          {
            ...row,
            until: nextUntil,
            version: row.version + 1,
            updatedAt: nowMs,
          },
          { op: 'expiry_changed', actor: 'user', before: row, nowMs },
        );
      }),
    'memory.restoreRetired': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const localToday = localDateString(nowMs);
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        if (effectiveStatus(row) === 'active') return row;
        // F17 source safety: never resurrect a memory whose supporting messages were deleted.
        refs(botId, row.sourceRefs);

        let nextTier = effectiveTier(row);
        let overflowed: MemoryOverflowNotice[] = [];
        if (nextTier === 'essential') {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: row.text, pinned: false },
            localToday,
          });
          if (plan.incomingFitsEssential) {
            if (plan.victims.length > 0) {
              overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
            }
          } else {
            nextTier = 'searchable';
          }
        }

        // Clear already-expired `until` so restored item is not immediately swept again.
        const nextUntil = isMemoryExpired(row, localToday) ? undefined : row.until;
        const saved = saveRevision(
          {
            ...row,
            status: 'active',
            enabled: true,
            tier: nextTier,
            until: nextUntil,
            retiredAt: undefined,
            retiredReason: undefined,
            retiredNote: undefined,
            retiredBatchId: undefined,
            mergedIntoId: undefined,
            version: row.version + 1,
            updatedAt: nowMs,
          },
          { op: 'restored', actor: 'user', before: row, nowMs },
        );
        readdGuardHooks?.clearMatching?.(botId, saved.text, nowMs);
        return overflowed.length > 0 ? { ...saved, overflowed } : saved;
      }),
    'memory.revisions': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const memoryId = text(input.id ?? input.memoryId, 'memoryId', 200);
      get(botId, memoryId);
      return store
        .list<MemoryRevision>('memory_revisions')
        .filter((row) => row.memoryId === memoryId && row.botId === botId)
        .sort((a, b) => b.version - a.version)
        .slice(0, 100);
    },
    'memory.setEnabled': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const localToday = localDateString(nowMs);
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        if (effectiveStatus(row) === 'retired') {
          throw new HostError('MEMORY_RETIRED_USE_RESTORE', { id: row.id });
        }
        const nextEnabled = bool(input.enabled, 'enabled');
        let nextTier = effectiveTier(row);
        let overflowed: MemoryOverflowNotice[] = [];

        if (nextEnabled && nextTier === 'essential') {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: row.text, pinned: false },
            localToday,
          });
          if (plan.incomingFitsEssential) {
            if (plan.victims.length > 0) {
              overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
            }
          } else {
            nextTier = 'searchable';
          }
        }

        const saved = saveRevision(
          {
            ...row,
            status: nextEnabled ? 'active' : 'paused',
            enabled: nextEnabled,
            tier: nextTier,
            ...(!nextEnabled ? { pinned: undefined, pinnedAt: undefined } : {}),
            version: row.version + 1,
            updatedAt: nowMs,
          },
          { op: nextEnabled ? 'restored' : 'paused', actor: 'user', before: row, nowMs },
        );
        return overflowed.length > 0 ? { ...saved, overflowed } : saved;
      }),
    'memory.revert': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const localToday = localDateString(nowMs);
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const number = integer(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER);
        const revision = read<MemoryRevision>(
          store,
          STORE_TABLES.memory_revisions,
          `${row.id}:${number}`,
          'MEMORY_REVISION_NOT_FOUND',
        );
        refs(botId, revision.sourceRefs);
        const revStatus = effectiveStatus(revision);
        let nextTier = effectiveTier(revision);
        let nextPinned = revision.pinned === true && revStatus === 'active' && nextTier === 'essential';
        let overflowed: MemoryOverflowNotice[] = [];

        if (revStatus === 'active' && nextTier === 'essential') {
          const plan = planEssentialOverflow({
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: revision.text, pinned: nextPinned },
            localToday,
          });
          if (plan.pinnedCapExceeded) {
            nextPinned = false;
          }
          if (plan.incomingFitsEssential) {
            if (plan.victims.length > 0) {
              overflowed = applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
            }
          } else {
            nextTier = 'searchable';
            nextPinned = false;
          }
        }

        const saved = saveRevision(
          {
            ...row,
            version: row.version + 1,
            text: revision.text,
            tier: nextTier,
            status: revStatus,
            enabled: revStatus === 'active',
            pinned: nextPinned ? true : undefined,
            pinnedAt: nextPinned ? (revision.pinnedAt ?? nowMs) : undefined,
            until: revision.until,
            sourceRefs: revision.sourceRefs,
            updatedAt: nowMs,
          },
          { op: 'restored', actor: 'user', before: row, nowMs },
        );
        return overflowed.length > 0 ? { ...saved, overflowed } : saved;
      }),
    'memory.delete': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const botId = text(input.botId, 'botId', 200);
        getBots().get(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        store.remove('memories', row.id);
        for (const revision of store.list<MemoryRevision>('memory_revisions')) {
          if (revision.memoryId === row.id) store.remove('memory_revisions', revision.id);
        }
        const epoch = bump(botId);
        appendChangeLog({
          botId,
          epoch,
          memoryId: row.id,
          op: 'deleted',
          actor: 'user',
          before: row,
          nowMs,
        });
        readdGuardHooks?.record?.(botId, row.id, row.text, 'user_delete', nowMs);
        return { id: row.id };
      }),
    'memory.candidates': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      const nowMs = clock();
      return store
        .list<Candidate>('memory_candidates')
        .filter(
          (row) =>
            row.botId === botId &&
            row.status !== 'invalidated' &&
            row.status !== 'expired' &&
            !isCandidateExpired(row, nowMs),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100);
    },
    'memory.applyCandidate': (input) =>
      store.transaction(() => {
        const item = candidate(input);
        const sourceRefs = refs(item.botId, item.sourceRefs);
        const target = item.targetMemoryId ? get(item.botId, item.targetMemoryId) : undefined;
        if (target && target.version !== item.targetVersion && target.version !== input.expectedMemoryVersion) {
          throw new HostError('VERSION_CONFLICT', { id: target.id, version: target.version });
        }
        const resolvedTier = Object.hasOwn(input, 'tier') ? input.tier : item.tier;
        const saved = save(
          {
            botId: item.botId,
            id: target?.id,
            expectedVersion: target?.version,
            text: input.editedText ?? input.text ?? item.text,
            ...(resolvedTier !== undefined ? { tier: resolvedTier } : {}),
            ...(Object.hasOwn(input, 'pinned') ? { pinned: input.pinned } : {}),
            ...(Object.hasOwn(input, 'until') ? { until: input.until } : item.until ? { until: item.until } : {}),
          },
          sourceRefs,
          { actor: 'user' },
        );
        store.put<Candidate>('memory_candidates', { ...item, status: 'accepted', version: item.version + 1 });
        return saved;
      }),
    'memory.rejectCandidate': (input) =>
      store.transaction(() => {
        const nowMs = clock();
        const item = candidate(input);
        const rejected = store.put<Candidate>('memory_candidates', {
          ...item,
          status: 'rejected',
          version: item.version + 1,
        });
        readdGuardHooks?.record?.(item.botId, item.id, item.text, 'candidate_reject', nowMs);
        return rejected;
      }),
  };

  /**
   * Stages a direct chat memory proposal into the F20 `memory_candidates` review queue.
   * Never silently activates a memory; the user explicitly approves or rejects it in UI.
   */
  function proposeDirect(
    botId: string,
    input: { text: string; targetMemoryId?: string; until?: string },
    sourceRefs: readonly string[],
  ) {
    return store.transaction(() => {
      const nowMs = clock();
      getBots().active(botId);
      const proposalText = text(input.text, 'text', MAX_SINGLE_ESSENTIAL_BYTES);
      if (containsSecretCredential(proposalText)) {
        return { proposed: false, skipped: true, reason: 'secret_forbidden' };
      }
      const validRefs = refs(botId, [...sourceRefs]);
      const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
      const target = targetId ? get(botId, targetId) : undefined;
      if (!target) {
        if (readdGuardHooks?.matches?.(botId, proposalText, nowMs)) {
          return { proposed: false, skipped: true, reason: 'recently_retired' };
        }
        if (hasSimilarActiveOrPending(botId, proposalText, nowMs)) {
          return { proposed: false, skipped: true, reason: 'duplicate_existing' };
        }
      }
      const validUntil = input.until !== undefined ? cleanLocalDate(input.until) : undefined;
      const candidateId = digest([
        botId,
        'direct-chat',
        proposalText,
        [...validRefs].sort(),
        target?.id,
        target?.version,
        validUntil,
      ]);
      const existing = store.get<Candidate>('memory_candidates', candidateId);
      if (existing && existing.status === 'pending' && !isCandidateExpired(existing, nowMs)) {
        return { proposed: true, candidateId: existing.id, pendingApproval: true, duplicate: true };
      }
      const saved = store.put<Candidate>('memory_candidates', {
        id: candidateId,
        version: (existing?.version ?? 0) + 1,
        botId,
        text: proposalText,
        sourceRefs: validRefs,
        reviewId: 'direct-chat',
        status: 'pending',
        targetMemoryId: target?.id,
        targetVersion: target?.version,
        ...(validUntil ? { until: validUntil } : {}),
        createdAt: nowMs,
      });
      return { proposed: true, candidateId: saved.id, pendingApproval: true };
    });
  }

  const saveAutoSettled = (
    botId: string,
    input: { text: string; targetMemoryId?: string; targetVersion?: number; until?: string },
    sourceRefs: readonly string[],
  ) =>
    saveAutoSettledMemory(
      {
        store,
        nowMs: clock(),
        assertBotActive: (bid) => getBots().active(bid),
        getMemory: get,
        validateRefs: refs,
        saveMemory: save,
      },
      botId,
      input,
      sourceRefs,
    );

  /**
   * Directly creates or updates an active BOT memory during an owner 1:1 turn
   * under `workspace_auto` or `trusted` policy (paired with a reversible
   * `save_memory` control action for one-click Undo). Deduplicates exact
   * normalized matches and auto-overflows oldest unpinned essential items when full.
   */
  function saveDirect(
    botId: string,
    input: { text: string; targetMemoryId?: string; until?: string },
    sourceRefs: readonly string[],
    ownerPrincipalId?: string,
  ): {
    memory: Memory;
    created: boolean;
    duplicate: boolean;
    overflowed?: MemoryOverflowNotice[];
    beforeSnapshot?: Data;
  } {
    return store.transaction(() => {
      getBots().active(botId);
      const body = text(input.text, 'text', MAX_SINGLE_ESSENTIAL_BYTES);
      const validRefs = refs(botId, [...sourceRefs]);
      const normalized = body.trim().toLowerCase();
      const scopeOwner = ownerPrincipalId?.trim() || 'owner';
      const originPatch = scopeOwner !== 'owner' ? { origin: { principalId: scopeOwner } } : {};
      const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
      if (targetId) {
        const target = get(botId, targetId);
        if (effectiveStatus(target) === 'active' && target.text.trim().toLowerCase() === normalized) {
          return { memory: target, created: false, duplicate: true };
        }
        const beforeSnapshot: Data = {
          id: target.id,
          version: target.version,
          text: target.text,
          tier: effectiveTier(target),
          enabled: target.enabled,
          status: effectiveStatus(target),
        };
        const saved = save(
          {
            botId,
            id: target.id,
            expectedVersion: target.version,
            text: body,
            ...originPatch,
            ...(input.until !== undefined ? { until: input.until } : {}),
          },
          validRefs,
          { forceEnabled: true, actor: 'bot' },
        );
        const { overflowed, ...memoryRow } = saved;
        return {
          memory: memoryRow,
          created: false,
          duplicate: false,
          ...(overflowed?.length ? { overflowed } : {}),
          beforeSnapshot,
        };
      }
      const duplicate = findActiveDuplicateMemory(store.list<Memory>('memories'), botId, scopeOwner, normalized);
      if (duplicate) return { memory: duplicate, created: false, duplicate: true };
      const saved = save(
        { botId, text: body, ...originPatch, ...(input.until !== undefined ? { until: input.until } : {}) },
        validRefs,
        { actor: 'bot' },
      );
      const { overflowed, ...memoryRow } = saved;
      return {
        memory: memoryRow,
        created: true,
        duplicate: false,
        ...(overflowed?.length ? { overflowed } : {}),
      };
    });
  }

  /**
   * Reverts a direct-applied `save_memory` control action with optimistic version
   * verification: disables a newly created memory, or restores the previous revision
   * when an existing memory was updated.
   */
  function undoDirectSave(botId: string, memoryId: string, expectedVersion: number, beforeSnapshot?: Data) {
    return store.transaction(() => {
      const nowMs = clock();
      const localToday = localDateString(nowMs);
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      version(row, expectedVersion);
      if (beforeSnapshot && typeof beforeSnapshot.version === 'number') {
        const prevRevision = store.get<MemoryRevision>('memory_revisions', `${row.id}:${beforeSnapshot.version}`);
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
            existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
            incoming: { id: row.id, text: restoredText, pinned: false },
            localToday,
          });
          if (plan.incomingFitsEssential) {
            if (plan.victims.length > 0) {
              applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
            }
          } else {
            restoredTier = 'searchable';
          }
        }
        return saveRevision(
          {
            ...row,
            version: row.version + 1,
            text: restoredText,
            tier: restoredTier,
            status: restoredStatus,
            enabled: restoredStatus === 'active',
            sourceRefs: prevRevision?.sourceRefs ?? row.sourceRefs,
            updatedAt: nowMs,
          },
          { op: 'restored', actor: 'user', before: row, nowMs },
        );
      }
      if (effectiveStatus(row) !== 'active') return row;
      return saveRevision(
        {
          ...row,
          status: 'paused',
          enabled: false,
          pinned: undefined,
          pinnedAt: undefined,
          version: row.version + 1,
          updatedAt: nowMs,
        },
        { op: 'paused', actor: 'user', before: row, nowMs },
      );
    });
  }

  /**
   * Disables an active effective memory while preserving its full revision history so it can be reverted.
   */
  function revokeEffective(botId: string, memoryId: string) {
    return store.transaction(() => {
      const nowMs = clock();
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      if (effectiveStatus(row) !== 'active') {
        return { forgotten: true, memoryId: row.id, version: row.version, alreadyDisabled: true };
      }
      const saved = saveRevision(
        {
          ...row,
          status: 'paused',
          enabled: false,
          pinned: undefined,
          pinnedAt: undefined,
          version: row.version + 1,
          updatedAt: nowMs,
        },
        { op: 'paused', actor: 'bot', before: row, nowMs },
      );
      readdGuardHooks?.record?.(botId, row.id, row.text, 'user_revoke', nowMs);
      return { forgotten: true, memoryId: saved.id, version: saved.version };
    });
  }

  /**
   * Re-enables a previously disabled memory with optimistic version verification (for Control-Plane Undo).
   */
  function restoreEffective(botId: string, memoryId: string, expectedVersion: number) {
    return store.transaction(() => {
      const nowMs = clock();
      const localToday = localDateString(nowMs);
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      version(row, expectedVersion);
      if (effectiveStatus(row) === 'active') return row;
      let nextTier = effectiveTier(row);
      if (nextTier === 'essential') {
        const plan = planEssentialOverflow({
          existingActiveEssentials: activeEssentialRows(botId, row.ownerPrincipalId),
          incoming: { id: row.id, text: row.text, pinned: false },
          localToday,
        });
        if (plan.incomingFitsEssential) {
          if (plan.victims.length > 0) {
            applyOverflowVictims(plan.victims, nowMs, currentEpoch(botId) + 1);
          }
        } else {
          nextTier = 'searchable';
        }
      }
      const saved = saveRevision(
        {
          ...row,
          status: 'active',
          enabled: true,
          tier: nextTier,
          version: row.version + 1,
          updatedAt: nowMs,
        },
        { op: 'restored', actor: 'user', before: row, nowMs },
      );
      readdGuardHooks?.clearMatching?.(botId, saved.text, nowMs);
      return saved;
    });
  }

  return {
    handlers,
    get,
    snapshot,
    previewSourceRemoval,
    invalidate,
    propose,
    proposeDirect,
    saveDirect,
    saveAutoSettled,
    hasSimilarActiveOrPending,
    undoDirectSave,
    revokeEffective,
    restoreEffective,
    getUserProfile,
    saveUserProfile,
    restoreUserProfile,
    refs,
    searchEffective,
    listEffectivePage,
    applyCurationMutation,
    setLatestUndoableBatchReader(reader: (botId: string) => MemoryCurationBatchPublicView | null) {
      latestUndoableBatchReader = reader;
    },
    setReaddGuardHooks(hooks: MemoryReaddGuardHooks) {
      readdGuardHooks = hooks;
    },
  };
}

export type Memories = ReturnType<typeof createMemory>;
