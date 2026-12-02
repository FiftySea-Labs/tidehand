import { HostError, type Data, type Handlers, type Item, type MemoryTier, type Store } from '../../shared/host';
import { bool, digest, id, integer, lookupText, optionalText, read, text, version } from './common';
import type { Bots } from './bots';

export const ESSENTIAL_MEMORY_BUDGET_BYTES = 8_192;
export const GLOBAL_USER_PROFILE_MAX_BYTES = 2_048;
export const GLOBAL_USER_PROFILE_TABLE = 'global_user_profile';
const GLOBAL_USER_PROFILE_ID = 'owner';
const RETRIEVAL_RESPONSE_BUDGET_BYTES = 8_192;
const PROFILE_SECRET_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

export type GlobalUserProfileRecord = Item & {
  id: 'owner';
  version: number;
  text: string;
  updatedAt: number;
};

export type Memory = Item & {
  version: number;
  botId: string;
  text: string;
  tier?: MemoryTier;
  enabled: boolean;
  userEdited?: boolean;
  sourceRefs: string[];
  updatedAt: number;
};
type Revision = Memory & { memoryId: string };
export type Candidate = Item & {
  version: number;
  botId: string;
  text: string;
  status: 'pending' | 'accepted' | 'rejected' | 'invalidated';
  sourceRefs: string[];
  reviewId: string;
  targetMemoryId?: string;
  targetVersion?: number;
  createdAt: number;
};
type Epoch = Item & { value: number };

function effectiveTier(row: Pick<Memory, 'tier'>): MemoryTier {
  return row.tier === 'searchable' ? 'searchable' : 'essential';
}

function normalizeTier(value: unknown, fallback: MemoryTier = 'essential'): MemoryTier {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'essential' || value === 'searchable') return value;
  throw new HostError('INVALID_FIELD', { field: 'tier' });
}

function byteLengthOf(items: readonly Pick<Memory, 'text'>[]): number {
  return items.reduce((sum, item) => sum + Buffer.byteLength(item.text, 'utf8'), 0);
}

export function createMemory(store: Store, getBots: () => Bots) {
  function get(botId: string, memoryId: string) {
    const result = read<Memory>(store, 'memories', memoryId, 'MEMORY_NOT_FOUND');
    if (botId !== result.botId) throw new HostError('MEMORY_NOT_FOUND');
    return result;
  }

  function refs(botId: string, value: unknown) {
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

  function snapshot(botId: string) {
    const active = store
      .list<Memory>('memories')
      .filter((row) => row.botId === botId && row.enabled)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const essentialItems = active.filter((row) => effectiveTier(row) === 'essential');
    const searchableCount = active.length - essentialItems.length;
    return {
      epoch: store.get<Epoch>('memory_epochs', botId)?.value ?? 0,
      items: active,
      essentialItems,
      essentialBytes: byteLengthOf(essentialItems),
      essentialLimit: ESSENTIAL_MEMORY_BUDGET_BYTES,
      searchableCount,
    };
  }

  function essentialBytesFor(
    botId: string,
    candidateRow?: { id?: string; text: string; enabled: boolean; tier: MemoryTier },
  ): number {
    const existing = store
      .list<Memory>('memories')
      .filter(
        (row) =>
          row.botId === botId && row.enabled && row.id !== candidateRow?.id && effectiveTier(row) === 'essential',
      );
    const base = byteLengthOf(existing);
    if (!candidateRow || !candidateRow.enabled || candidateRow.tier !== 'essential') return base;
    return base + Buffer.byteLength(candidateRow.text, 'utf8');
  }

  function bump(botId: string) {
    store.put<Epoch>('memory_epochs', { id: botId, value: snapshot(botId).epoch + 1 });
  }

  function saveRevision(row: Memory) {
    const normalized: Memory = { ...row, tier: effectiveTier(row) };
    store.put<Revision>('memory_revisions', {
      ...normalized,
      id: normalized.id + ':' + normalized.version,
      memoryId: normalized.id,
    });
    store.put<Memory>('memories', normalized);
    bump(normalized.botId);
    return normalized;
  }

  function save(
    input: Data,
    adoptedRefs?: string[],
    options?: { autoDemoteOnOverflow?: boolean; forceEnabled?: boolean; userEdited?: boolean },
  ) {
    return store.transaction(() => {
      const botId = text(input.botId, 'botId', 200);
      getBots().active(botId);
      const memoryId = optionalText(input.id, 'memoryId', 200);
      const previous = memoryId ? get(botId, memoryId) : undefined;
      if (previous) version(previous, input.expectedVersion);
      const sourceRefs =
        adoptedRefs ?? (input.sourceRefs === undefined ? (previous?.sourceRefs ?? []) : refs(botId, input.sourceRefs));
      const body = text(input.text, 'text', 4000);
      const enabled = options?.forceEnabled === true ? true : (previous?.enabled ?? true);
      let tier = Object.hasOwn(input, 'tier') ? normalizeTier(input.tier) : effectiveTier(previous ?? {});

      if (enabled && tier === 'essential') {
        const projected = essentialBytesFor(botId, { id: previous?.id, text: body, enabled, tier });
        if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) {
          if (options?.autoDemoteOnOverflow || !Object.hasOwn(input, 'tier')) {
            tier = 'searchable';
          } else {
            throw new HostError('MEMORY_ESSENTIAL_BUDGET_EXCEEDED', {
              usedBytes: projected,
              maxBytes: ESSENTIAL_MEMORY_BUDGET_BYTES,
            });
          }
        }
      }

      const userEdited = options?.userEdited === true ? true : previous?.userEdited;
      return saveRevision({
        id: previous?.id ?? id(),
        version: (previous?.version ?? 0) + 1,
        botId,
        text: body,
        tier,
        enabled,
        ...(userEdited ? { userEdited: true } : {}),
        sourceRefs,
        updatedAt: Date.now(),
      });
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
    let changed = false;
    const references = (row: { botId: string; sourceRefs: string[] }) =>
      row.botId === botId && row.sourceRefs.some((ref) => removed.has(ref));
    for (const row of store.list<Memory>('memories').filter(references)) {
      store.remove('memories', row.id);
      changed = true;
    }
    for (const row of store.list<Revision>('memory_revisions').filter(references))
      store.remove('memory_revisions', row.id);
    for (const row of store.list<Candidate>('memory_candidates').filter(references)) {
      store.put<Candidate>('memory_candidates', { ...row, text: '', status: 'invalidated', version: row.version + 1 });
    }
    if (changed) bump(botId);
  }

  function propose(botId: string, reviewId: string, input: Data, allowed: readonly string[]) {
    const proposalText = text(input.text, 'text', 4000);
    const sourceRefs = refs(botId, input.sourceRefs);
    if (!sourceRefs.length || sourceRefs.some((source) => !allowed.includes(source)))
      throw new HostError('MEMORY_SOURCE_NOT_FOUND');
    const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
    const target = targetId ? get(botId, targetId) : undefined;
    const candidateId = digest([botId, proposalText, sourceRefs.sort(), target?.id, target?.version]);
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
        createdAt: Date.now(),
      }
    );
  }

  function candidate(input: Data) {
    const botId = text(input.botId, 'botId', 200);
    getBots().active(botId);
    const item = read<Candidate>(
      store,
      'memory_candidates',
      text(input.candidateId ?? input.id, 'candidateId', 200),
      'CANDIDATE_NOT_FOUND',
    );
    if (item.botId !== botId) throw new HostError('CANDIDATE_NOT_FOUND');
    version(item, input.expectedVersion ?? input.expectedCandidateVersion);
    if (item.status !== 'pending') throw new HostError('CANDIDATE_RESOLVED');
    return item;
  }

  /**
   * Read-only FTS5 retrieval for BOT tools: strictly scoped to active effective memories of `botId`,
   * never exposing disabled entries, historical revisions, pending candidates, or cross-BOT data.
   */
  function searchEffective(botId: string, query: string, limit = 8) {
    const needle = query.trim().slice(0, 200);
    const cap = Math.max(1, Math.min(10, Math.trunc(limit)));
    const matches = needle
      ? lookupText<Memory>(store, 'memories', botId, needle, 'text')
      : store.list<Memory>('memories');
    const filtered = matches
      .filter((row) => row.botId === botId && row.enabled)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    const results: Array<{ id: string; text: string; tier: MemoryTier; updatedAt: number }> = [];
    let hasMore = filtered.length > cap;
    for (const row of filtered.slice(0, cap)) {
      const item = { id: row.id, text: row.text, tier: effectiveTier(row), updatedAt: row.updatedAt };
      if (
        Buffer.byteLength(JSON.stringify({ memories: [...results, item], hasMore: true }), 'utf8') >
        RETRIEVAL_RESPONSE_BUDGET_BYTES
      ) {
        hasMore = true;
        break;
      }
      results.push(item);
    }
    return { memories: results, hasMore };
  }

  /**
   * Read-only bounded pagination over active effective memories of `botId` for BOT tools.
   */
  function listEffectivePage(botId: string, cursor?: string, limit = 15) {
    const cap = Math.max(1, Math.min(20, Math.trunc(limit)));
    const active = store
      .list<Memory>('memories')
      .filter((row) => row.botId === botId && row.enabled)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const startIndex = cursor ? Math.max(0, active.findIndex((row) => row.id === cursor) + 1) : 0;
    const slice = active.slice(startIndex, startIndex + cap + 1);
    let hasMore = slice.length > cap;
    const results: Array<{ id: string; text: string; tier: MemoryTier; updatedAt: number }> = [];
    for (const row of slice.slice(0, cap)) {
      const item = { id: row.id, text: row.text, tier: effectiveTier(row), updatedAt: row.updatedAt };
      if (
        Buffer.byteLength(JSON.stringify({ memories: [...results, item], hasMore: true, nextCursor: row.id }), 'utf8') >
        RETRIEVAL_RESPONSE_BUDGET_BYTES
      ) {
        hasMore = true;
        break;
      }
      results.push(item);
    }
    return {
      memories: results,
      hasMore,
      nextCursor: hasMore ? (results.at(-1)?.id ?? null) : null,
    };
  }

  function getUserProfile(): GlobalUserProfileRecord & { bytes: number; maxBytes: number } {
    const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
    const body = existing?.text ?? '';
    return {
      id: GLOBAL_USER_PROFILE_ID,
      version: existing?.version ?? 0,
      text: body,
      updatedAt: existing?.updatedAt ?? 0,
      bytes: Buffer.byteLength(body, 'utf8'),
      maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
    };
  }

  function saveUserProfile(input: Data): GlobalUserProfileRecord & { bytes: number; maxBytes: number } {
    return store.transaction(() => {
      const existing = store.get<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, GLOBAL_USER_PROFILE_ID);
      if (existing || input.expectedVersion !== undefined) {
        if (existing) version(existing, input.expectedVersion);
        else if (input.expectedVersion !== 0) {
          throw new HostError('VERSION_CONFLICT', { id: GLOBAL_USER_PROFILE_ID, version: 0 });
        }
      }
      const rawText = typeof input.text === 'string' ? input.text.trim() : '';
      if (typeof input.text !== 'string') {
        throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Expected string.' });
      }
      if (PROFILE_SECRET_RE.test(rawText)) {
        throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
          field: 'text',
          reason: 'Global user profile must not contain API keys, tokens, or credentials.',
        });
      }
      const bytes = Buffer.byteLength(rawText, 'utf8');
      if (bytes > GLOBAL_USER_PROFILE_MAX_BYTES) {
        throw new HostError('USER_PROFILE_BUDGET_EXCEEDED', {
          bytes,
          maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES,
        });
      }
      const saved = store.put<GlobalUserProfileRecord>(GLOBAL_USER_PROFILE_TABLE, {
        id: GLOBAL_USER_PROFILE_ID,
        version: (existing?.version ?? 0) + 1,
        text: rawText,
        updatedAt: Date.now(),
      });
      return { ...saved, bytes, maxBytes: GLOBAL_USER_PROFILE_MAX_BYTES };
    });
  }

  function restoreUserProfile(beforeSnapshot: Data, expectedVersion: number) {
    const prevText = typeof beforeSnapshot.text === 'string' ? beforeSnapshot.text : '';
    return saveUserProfile({ text: prevText, expectedVersion });
  }

  const handlers: Handlers = {
    'profile.get': () => getUserProfile(),
    'profile.save': (input) => saveUserProfile(input),
    'memory.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      const query = optionalText(input.query, 'query', 200);
      const rows = query ? lookupText<Memory>(store, 'memories', botId, query, 'text') : store.list<Memory>('memories');
      return rows
        .filter((row) => row.botId === botId && (input.includeInactive === true || row.enabled))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200)
        .map((row) => ({ ...row, tier: effectiveTier(row) }));
    },
    'memory.search': (input) => handlers['memory.list'](input),
    'memory.budget': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      const snap = snapshot(botId);
      return {
        essentialBytes: snap.essentialBytes,
        essentialLimit: snap.essentialLimit,
        essentialCount: snap.essentialItems.length,
        searchableCount: snap.searchableCount,
        totalActiveCount: snap.items.length,
      };
    },
    'memory.save': (input) => save(input, undefined, { userEdited: true }),
    'memory.setTier': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nextTier = normalizeTier(input.tier);
        if (row.enabled && nextTier === 'essential') {
          const projected = essentialBytesFor(botId, {
            id: row.id,
            text: row.text,
            enabled: row.enabled,
            tier: nextTier,
          });
          if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) {
            throw new HostError('MEMORY_ESSENTIAL_BUDGET_EXCEEDED', {
              usedBytes: projected,
              maxBytes: ESSENTIAL_MEMORY_BUDGET_BYTES,
            });
          }
        }
        return saveRevision({ ...row, tier: nextTier, version: row.version + 1, updatedAt: Date.now() });
      }),
    'memory.revisions': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const memoryId = text(input.id ?? input.memoryId, 'memoryId', 200);
      get(botId, memoryId);
      return store
        .list<Revision>('memory_revisions')
        .filter((row) => row.memoryId === memoryId && row.botId === botId)
        .sort((a, b) => b.version - a.version)
        .slice(0, 100);
    },
    'memory.setEnabled': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const nextEnabled = bool(input.enabled, 'enabled');
        let nextTier = effectiveTier(row);
        if (nextEnabled && nextTier === 'essential') {
          const projected = essentialBytesFor(botId, { id: row.id, text: row.text, enabled: true, tier: nextTier });
          if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) nextTier = 'searchable';
        }
        return saveRevision({
          ...row,
          enabled: nextEnabled,
          tier: nextTier,
          version: row.version + 1,
          updatedAt: Date.now(),
        });
      }),
    'memory.revert': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        getBots().active(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        const number = integer(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER);
        const revision = read<Revision>(store, 'memory_revisions', row.id + ':' + number, 'MEMORY_REVISION_NOT_FOUND');
        refs(botId, revision.sourceRefs);
        let nextTier = effectiveTier(revision);
        if (revision.enabled && nextTier === 'essential') {
          const projected = essentialBytesFor(botId, {
            id: row.id,
            text: revision.text,
            enabled: true,
            tier: nextTier,
          });
          if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) nextTier = 'searchable';
        }
        return saveRevision({
          ...row,
          version: row.version + 1,
          text: revision.text,
          tier: nextTier,
          enabled: revision.enabled,
          sourceRefs: revision.sourceRefs,
          updatedAt: Date.now(),
        });
      }),
    'memory.delete': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        getBots().get(botId);
        const row = get(botId, text(input.id ?? input.memoryId, 'memoryId', 200));
        version(row, input.expectedVersion);
        store.remove('memories', row.id);
        for (const revision of store.list<Revision>('memory_revisions')) {
          if (revision.memoryId === row.id) store.remove('memory_revisions', revision.id);
        }
        bump(botId);
        return { id: row.id };
      }),
    'memory.candidates': (input) => {
      const botId = text(input.botId, 'botId', 200);
      getBots().get(botId);
      return store
        .list<Candidate>('memory_candidates')
        .filter((row) => row.botId === botId && row.status !== 'invalidated')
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
        const saved = save(
          {
            botId: item.botId,
            id: target?.id,
            expectedVersion: target?.version,
            text: input.editedText ?? input.text ?? item.text,
            ...(Object.hasOwn(input, 'tier') ? { tier: input.tier } : {}),
          },
          sourceRefs,
          { autoDemoteOnOverflow: true },
        );
        store.put<Candidate>('memory_candidates', { ...item, status: 'accepted', version: item.version + 1 });
        return saved;
      }),
    'memory.rejectCandidate': (input) =>
      store.transaction(() => {
        const item = candidate(input);
        return store.put<Candidate>('memory_candidates', { ...item, status: 'rejected', version: item.version + 1 });
      }),
  };

  /**
   * Stages a direct chat memory proposal into the F20 `memory_candidates` review queue.
   * Never silently activates a memory; the user explicitly approves or rejects it in UI.
   */
  function proposeDirect(
    botId: string,
    input: { text: string; targetMemoryId?: string },
    sourceRefs: readonly string[],
  ) {
    return store.transaction(() => {
      getBots().active(botId);
      const proposalText = text(input.text, 'text', 2000);
      const validRefs = refs(botId, [...sourceRefs]);
      const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
      const target = targetId ? get(botId, targetId) : undefined;
      const candidateId = digest([
        botId,
        'direct-chat',
        proposalText,
        [...validRefs].sort(),
        target?.id,
        target?.version,
      ]);
      const existing = store.get<Candidate>('memory_candidates', candidateId);
      if (existing && existing.status === 'pending') {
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
        createdAt: Date.now(),
      });
      return { proposed: true, candidateId: saved.id, pendingApproval: true };
    });
  }

  /**
   * Directly creates or updates an active BOT memory during an owner 1:1 turn
   * under `workspace_auto` or `trusted` policy (paired with a reversible
   * `save_memory` control action for one-click Undo). Deduplicates exact
   * normalized matches against existing active memories.
   */
  function saveDirect(
    botId: string,
    input: { text: string; targetMemoryId?: string },
    sourceRefs: readonly string[],
  ): {
    memory: Memory;
    created: boolean;
    duplicate: boolean;
    beforeSnapshot?: Data;
  } {
    return store.transaction(() => {
      getBots().active(botId);
      const body = text(input.text, 'text', 2000);
      const validRefs = refs(botId, [...sourceRefs]);
      const normalized = body.trim().toLowerCase();
      const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);
      if (targetId) {
        const target = get(botId, targetId);
        if (target.enabled && target.text.trim().toLowerCase() === normalized) {
          return { memory: { ...target, tier: effectiveTier(target) }, created: false, duplicate: true };
        }
        const beforeSnapshot: Data = {
          id: target.id,
          version: target.version,
          text: target.text,
          tier: effectiveTier(target),
          enabled: target.enabled,
        };
        const saved = save(
          {
            botId,
            id: target.id,
            expectedVersion: target.version,
            text: body,
          },
          validRefs,
          { autoDemoteOnOverflow: true, forceEnabled: true },
        );
        return { memory: saved, created: false, duplicate: false, beforeSnapshot };
      }

      const duplicate = store
        .list<Memory>('memories')
        .find((row) => row.botId === botId && row.enabled && row.text.trim().toLowerCase() === normalized);
      if (duplicate) {
        return { memory: { ...duplicate, tier: effectiveTier(duplicate) }, created: false, duplicate: true };
      }

      const saved = save(
        {
          botId,
          text: body,
        },
        validRefs,
        { autoDemoteOnOverflow: true },
      );
      return { memory: saved, created: true, duplicate: false };
    });
  }

  /**
   * Reverts a direct-applied `save_memory` control action with optimistic version
   * verification: disables a newly created memory, or restores the previous revision
   * when an existing memory was updated.
   */
  function undoDirectSave(botId: string, memoryId: string, expectedVersion: number, beforeSnapshot?: Data) {
    return store.transaction(() => {
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      version(row, expectedVersion);
      if (beforeSnapshot && typeof beforeSnapshot.version === 'number') {
        const prevRevision = store.get<Revision>('memory_revisions', row.id + ':' + beforeSnapshot.version);
        const restoredText =
          prevRevision?.text ?? (typeof beforeSnapshot.text === 'string' ? beforeSnapshot.text : row.text);
        const restoredEnabled =
          prevRevision?.enabled ?? (typeof beforeSnapshot.enabled === 'boolean' ? beforeSnapshot.enabled : true);
        let restoredTier = effectiveTier({
          tier:
            prevRevision?.tier ??
            (beforeSnapshot.tier === 'essential' || beforeSnapshot.tier === 'searchable'
              ? beforeSnapshot.tier
              : row.tier),
        });
        if (restoredEnabled && restoredTier === 'essential') {
          const projected = essentialBytesFor(botId, {
            id: row.id,
            text: restoredText,
            enabled: true,
            tier: restoredTier,
          });
          if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) restoredTier = 'searchable';
        }
        return saveRevision({
          ...row,
          version: row.version + 1,
          text: restoredText,
          tier: restoredTier,
          enabled: restoredEnabled,
          sourceRefs: prevRevision?.sourceRefs ?? row.sourceRefs,
          updatedAt: Date.now(),
        });
      }
      if (!row.enabled) return row;
      return saveRevision({
        ...row,
        enabled: false,
        version: row.version + 1,
        updatedAt: Date.now(),
      });
    });
  }

  /**
   * Disables an active effective memory while preserving its full revision history so it can be reverted.
   */
  function revokeEffective(botId: string, memoryId: string) {
    return store.transaction(() => {
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      if (!row.enabled) {
        return { forgotten: true, memoryId: row.id, version: row.version, alreadyDisabled: true };
      }
      const saved = saveRevision({
        ...row,
        enabled: false,
        version: row.version + 1,
        updatedAt: Date.now(),
      });
      return { forgotten: true, memoryId: saved.id, version: saved.version };
    });
  }

  /**
   * Re-enables a previously disabled memory with optimistic version verification (for Control-Plane Undo).
   */
  function restoreEffective(botId: string, memoryId: string, expectedVersion: number) {
    return store.transaction(() => {
      getBots().active(botId);
      const row = get(botId, text(memoryId, 'memoryId', 200));
      version(row, expectedVersion);
      if (row.enabled) return row;
      let nextTier = effectiveTier(row);
      if (nextTier === 'essential') {
        const projected = essentialBytesFor(botId, { id: row.id, text: row.text, enabled: true, tier: nextTier });
        if (projected > ESSENTIAL_MEMORY_BUDGET_BYTES) nextTier = 'searchable';
      }
      return saveRevision({
        ...row,
        enabled: true,
        tier: nextTier,
        version: row.version + 1,
        updatedAt: Date.now(),
      });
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
    undoDirectSave,
    revokeEffective,
    restoreEffective,
    getUserProfile,
    saveUserProfile,
    restoreUserProfile,
    refs,
    searchEffective,
    listEffectivePage,
  };
}

export type Memories = ReturnType<typeof createMemory>;
