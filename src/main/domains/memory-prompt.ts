import { createHash } from 'node:crypto';
import type { Store } from '../../shared/host';
import { estimateTokens } from '../context/tokens';
import {
  effectiveStatus,
  effectiveTier,
  isMemoryEffectiveForPrompt,
  isMemoryExpired,
  localDateString,
  MEMORY_CHANGE_LOG_TABLE,
  MEMORY_SESSION_SNAPSHOTS_TABLE,
  type FrozenMemoryItemRef,
  type Memory,
  type MemoryChangeLogEntry,
  type MemorySessionSnapshot,
} from './memory-model';
import { formatUserProfilePromptText } from './user-profile';
import { STORE_TABLES } from '../../shared/store-tables';
import { queryMemoriesForBot } from '../storage/domain-indexed-queries';

const WINDOW_MEMORY_SHARE = 0.02;
const MIN_WINDOW_MEMORY_TOKENS = 512;
const MAX_DELTA_BLOCK_CHARS = 2_400;
const REFREEZE_DELTA_THRESHOLD = 15;
const REFREEZE_IDLE_TTL_MS = 6 * 60_000;

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function shortMemoryId(memoryId: string): string {
  return memoryId.length <= 8 ? memoryId : memoryId.slice(0, 8);
}

function monthDayTag(ts: number): string {
  const iso = new Date(ts).toISOString();
  return iso.slice(5, 10);
}

export function formatPromptMemoryLine(
  item: Pick<Memory, 'id' | 'text' | 'createdAt' | 'updatedAt' | 'pinned' | 'until'>,
): string {
  const tags = [shortMemoryId(item.id), monthDayTag(item.createdAt ?? item.updatedAt)];
  if (item.pinned) tags.push('pinned');
  if (item.until) tags.push(`until ${item.until}`);
  return `- ${item.text} [${tags.join(' · ')}]`;
}

/**
 * Selects high-priority active essential memories within 2% of the target model's
 * context window, then renders them in stable creation order (`createdAt ASC, id ASC`)
 * so edits do not shuffle earlier lines.
 */
export function fitMemoriesToWindow(
  activeEssentials: readonly Memory[],
  windowTokens: number,
  localToday: string,
): { selected: Memory[]; omittedCount: number } {
  const effective = activeEssentials.filter(
    (row) => effectiveTier(row) === 'essential' && isMemoryEffectiveForPrompt(row, localToday),
  );
  if (effective.length === 0) return { selected: [], omittedCount: 0 };

  const tokenBudget = Math.max(MIN_WINDOW_MEMORY_TOKENS, Math.floor(windowTokens * WINDOW_MEMORY_SHARE));
  const prioritized = [...effective].sort((a, b) => {
    const pinDiff = Number(b.pinned === true) - Number(a.pinned === true);
    if (pinDiff !== 0) return pinDiff;
    const createdDiff = (b.createdAt ?? b.updatedAt) - (a.createdAt ?? a.updatedAt);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });

  const keptIds = new Set<string>();
  let usedTokens = 0;
  for (const item of prioritized) {
    const cost = estimateTokens(formatPromptMemoryLine(item));
    if (keptIds.size > 0 && usedTokens + cost > tokenBudget) continue;
    keptIds.add(item.id);
    usedTokens += cost;
  }

  const selected = effective
    .filter((item) => keptIds.has(item.id))
    .sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id));

  return {
    selected,
    omittedCount: Math.max(0, effective.length - selected.length),
  };
}

export function renderFrozenMemoryBlock(
  selected: readonly Memory[],
  searchableCount: number,
  omittedCount: number,
): string {
  if (selected.length === 0) return '';
  const lines = [
    'User-confirmed preferences (frozen at segment start; any mid-session updates appear in <turn-context>):',
    ...selected.map((item) => formatPromptMemoryLine(item)),
  ];
  const extraCount = searchableCount + omittedCount;
  if (extraCount > 0) {
    lines.push(`(${extraCount} additional memories available via memory_search / memory_list.)`);
  }
  return lines.join('\n');
}

export function memorySnapshotId(
  scopeKind: 'bot_chat' | 'group_chat',
  botId: string,
  sessionId: string,
  compactionKey: string,
  permissionScope = 'm1p1',
): string {
  return scopeKind === 'group_chat'
    ? `group:${sessionId}:${botId}:${compactionKey}:${permissionScope}`
    : `bot:${sessionId}:${compactionKey}:${permissionScope}`;
}

export function removeSessionMemorySnapshots(store: Store, sessionId: string): void {
  const lanePrefix = `${sessionId}:`;
  for (const row of store.list<MemorySessionSnapshot>(MEMORY_SESSION_SNAPSHOTS_TABLE)) {
    if (row.sessionId === sessionId || row.sessionId.startsWith(lanePrefix)) {
      store.remove(MEMORY_SESSION_SNAPSHOTS_TABLE, row.id);
    }
  }
}

export interface FreezeMemorySnapshotParams {
  store: Store;
  scopeKind: 'bot_chat' | 'group_chat';
  botId: string;
  sessionId: string;
  compactionKey: string;
  memoryEpoch: number;
  activeEssentials: readonly Memory[];
  searchableCount: number;
  windowTokens: number;
  memoryAllowed?: boolean;
  profileAllowed: boolean;
  userProfile?: { version: number; displayName?: string; text: string };
  nowMs?: number;
  forceRefreeze?: boolean;
}

export function getOrFreezeSessionMemorySnapshot(params: FreezeMemorySnapshotParams): {
  snapshot: MemorySessionSnapshot;
  freshlyFrozen: boolean;
} {
  const now = params.nowMs ?? Date.now();
  const localToday = localDateString(now);
  const memoryAllowed = params.memoryAllowed !== false;
  const permissionScope = `m${memoryAllowed ? 1 : 0}p${params.profileAllowed ? 1 : 0}`;
  const key = memorySnapshotId(params.scopeKind, params.botId, params.sessionId, params.compactionKey, permissionScope);
  const existing = params.store.get<MemorySessionSnapshot>(MEMORY_SESSION_SNAPSHOTS_TABLE, key);

  const shouldTtlRefreeze =
    existing !== undefined &&
    existing.deltaAccumulatedCount >= REFREEZE_DELTA_THRESHOLD &&
    now - existing.lastUsedAt >= REFREEZE_IDLE_TTL_MS;

  if (existing && !params.forceRefreeze && !shouldTtlRefreeze) {
    return { snapshot: existing, freshlyFrozen: false };
  }

  const { selected, omittedCount } = memoryAllowed
    ? fitMemoriesToWindow(params.activeEssentials, params.windowTokens, localToday)
    : { selected: [] as Memory[], omittedCount: 0 };
  const renderedBlock = memoryAllowed ? renderFrozenMemoryBlock(selected, params.searchableCount, omittedCount) : '';
  const frozenItems: FrozenMemoryItemRef[] = selected.map((item) => ({
    id: item.id,
    version: item.version,
    ...(item.until ? { until: item.until } : {}),
    textHash: shortHash(item.text),
  }));

  const renderedProfile = params.profileAllowed ? formatUserProfilePromptText(params.userProfile) : undefined;
  const created: MemorySessionSnapshot = {
    id: key,
    botId: params.botId,
    sessionId: params.sessionId,
    scopeKind: params.scopeKind,
    compactionKey: params.compactionKey,
    frozenEpoch: params.memoryEpoch,
    frozenDate: localToday,
    profileVersion: params.profileAllowed ? (params.userProfile?.version ?? 0) : 0,
    ...(renderedProfile ? { renderedProfile } : {}),
    renderedBlock,
    frozenItems,
    searchableCountAtFreeze: params.searchableCount,
    omittedCountAtFreeze: omittedCount,
    deltaAccumulatedCount: 0,
    frozenAt: now,
    lastUsedAt: now,
  };

  params.store.put<MemorySessionSnapshot>(MEMORY_SESSION_SNAPSHOTS_TABLE, created);
  return { snapshot: created, freshlyFrozen: true };
}

export function touchMemorySnapshotDelta(
  store: Store,
  snapshot: MemorySessionSnapshot,
  deltaItemCount: number,
  nowMs = Date.now(),
): void {
  store.put<MemorySessionSnapshot>(MEMORY_SESSION_SNAPSHOTS_TABLE, {
    ...snapshot,
    deltaAccumulatedCount: snapshot.deltaAccumulatedCount + deltaItemCount,
    lastUsedAt: nowMs,
  });
}

export interface MemoryTurnDeltaParams {
  store: Store;
  botId: string;
  snapshot: MemorySessionSnapshot;
  watermarkEpoch?: number;
  watermarkDate?: string;
  currentEpoch: number;
  localToday: string;
  liveActiveEssentials: readonly Memory[];
  liveSearchableCount: number;
  memoryAllowed: boolean;
  profileAllowed: boolean;
  watermarkProfileVersion?: number;
  userProfile?: { version: number; displayName?: string; text: string };
}

export interface MemoryTurnDeltaResult {
  lines: string[];
  deltaCount: number;
  dateChanged: boolean;
  /** Active memory IDs injected into `<turn-context>` via `<memory-delta>` or `<memory-refresh>`. */
  deltaMemoryIds: string[];
}

/**
 * Computes a compact, prefix-cache-friendly delta block for `<turn-context>`.
 * Never mutates the frozen system prompt; falls back to a bounded `<memory-refresh>`
 * inside `<turn-context>` when the delta would be longer than the full active essential list.
 */
export function computeMemoryTurnDelta(params: MemoryTurnDeltaParams): MemoryTurnDeltaResult {
  const lines: string[] = [];
  let deltaCount = 0;
  const deltaMemoryIds: string[] = [];

  const effectiveWatermarkDate = params.watermarkDate ?? params.snapshot.frozenDate;
  const dateChanged = params.localToday > effectiveWatermarkDate;
  if (dateChanged) {
    let weekday = '';
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const dateRef = new Date(`${params.localToday}T12:00:00Z`);
      weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(dateRef);
    } catch {
      // Ignore formatting error.
    }
    lines.push(`Date updated: Local date ${params.localToday}${weekday ? ` (${weekday})` : ''}.`);
  }

  if (params.memoryAllowed) {
    const hadNoPriorMemory = params.watermarkEpoch === undefined;
    const effectiveWatermarkEpoch = params.watermarkEpoch ?? 0;
    const epochChanged = hadNoPriorMemory || params.currentEpoch !== effectiveWatermarkEpoch;
    const newlyExpiredMap = new Map<string, string>();
    if (dateChanged && !hadNoPriorMemory) {
      for (const item of params.snapshot.frozenItems) {
        if (item.until && params.localToday > item.until && effectiveWatermarkDate <= item.until) {
          newlyExpiredMap.set(item.id, item.until);
        }
      }
      for (const row of queryMemoriesForBot<Memory>(params.store, params.botId)) {
        if (
          effectiveStatus(row) === 'active' &&
          effectiveTier(row) === 'essential' &&
          row.until &&
          params.localToday > row.until &&
          effectiveWatermarkDate <= row.until
        ) {
          newlyExpiredMap.set(row.id, row.until);
        }
      }
    }

    if (epochChanged || newlyExpiredMap.size > 0) {
      const liveById = new Map<string, Memory>();
      for (const row of params.liveActiveEssentials) {
        if (
          effectiveStatus(row) === 'active' &&
          effectiveTier(row) === 'essential' &&
          !isMemoryExpired(row, params.localToday)
        ) {
          liveById.set(row.id, row);
        }
      }

      const addedOrUpdated = new Map<string, Memory>();
      const movedToSearchable = new Set<string>();
      const removedOrInactive = new Map<string, string>();

      for (const [expiredId, expiredUntil] of newlyExpiredMap) {
        if (!liveById.has(expiredId)) {
          removedOrInactive.set(expiredId, `expired ${expiredUntil}`);
        }
      }

      if (hadNoPriorMemory) {
        for (const [id, live] of liveById) {
          addedOrUpdated.set(id, live);
        }
      } else if (epochChanged) {
        const allLogs = params.store
          .list<MemoryChangeLogEntry>(MEMORY_CHANGE_LOG_TABLE)
          .filter((entry) => entry.botId === params.botId)
          .sort((a, b) => a.epoch - b.epoch || a.createdAt - b.createdAt);

        const earliestEpoch = allLogs[0]?.epoch ?? Number.POSITIVE_INFINITY;
        const canUseChangeLog = allLogs.length > 0 && effectiveWatermarkEpoch + 1 >= earliestEpoch;

        if (canUseChangeLog) {
          const relevant = allLogs.filter(
            (entry) => entry.epoch > effectiveWatermarkEpoch && entry.epoch <= params.currentEpoch,
          );
          const touchedIds = new Set(relevant.map((entry) => entry.memoryId));
          for (const memoryId of touchedIds) {
            const live = liveById.get(memoryId);
            if (live) {
              addedOrUpdated.set(memoryId, live);
              continue;
            }
            const currentRow = params.store.get<Memory>(STORE_TABLES.memories, memoryId);
            if (currentRow && effectiveStatus(currentRow) === 'active' && effectiveTier(currentRow) === 'searchable') {
              movedToSearchable.add(memoryId);
            } else if (currentRow && isMemoryExpired(currentRow, params.localToday)) {
              removedOrInactive.set(memoryId, `expired ${currentRow.until}`);
            } else {
              const lastOp = [...relevant].reverse().find((entry) => entry.memoryId === memoryId)?.op;
              removedOrInactive.set(memoryId, lastOp === 'paused' ? 'paused' : 'retired or removed');
            }
          }
        } else {
          // Fallback full-set diff against frozen items when change log rotated past watermarkEpoch.
          const frozenById = new Map(params.snapshot.frozenItems.map((item) => [item.id, item]));
          for (const [id, live] of liveById) {
            const prev = frozenById.get(id);
            if (!prev || prev.textHash !== shortHash(live.text) || prev.until !== live.until) {
              addedOrUpdated.set(id, live);
            }
          }
          for (const [id] of frozenById) {
            if (!liveById.has(id)) {
              const currentRow = params.store.get<Memory>(STORE_TABLES.memories, id);
              if (
                currentRow &&
                effectiveStatus(currentRow) === 'active' &&
                effectiveTier(currentRow) === 'searchable'
              ) {
                movedToSearchable.add(id);
              } else {
                removedOrInactive.set(id, 'no longer active');
              }
            }
          }
        }
      }

      deltaCount = addedOrUpdated.size + movedToSearchable.size + removedOrInactive.size;
      if (deltaCount > 0) {
        const deltaParts: string[] = [`<memory-delta epoch="${params.currentEpoch}">`];
        if (addedOrUpdated.size > 0) {
          deltaParts.push('Added or updated essential memories:');
          const sorted = [...addedOrUpdated.values()].sort(
            (a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id),
          );
          for (const item of sorted) {
            deltaParts.push(formatPromptMemoryLine(item));
          }
        }
        if (movedToSearchable.size > 0) {
          deltaParts.push(
            `Moved to searchable (still retrievable via memory_search): ${[...movedToSearchable].map(shortMemoryId).join(', ')}`,
          );
        }
        if (removedOrInactive.size > 0) {
          deltaParts.push('No longer active (disregard from earlier frozen memories):');
          for (const [id, reason] of removedOrInactive) {
            deltaParts.push(`- [${shortMemoryId(id)}] (${reason})`);
          }
        }
        deltaParts.push(`Active count: ${liveById.size} essential, ${params.liveSearchableCount} searchable.`);
        deltaParts.push('</memory-delta>');
        const deltaText = deltaParts.join('\n');

        // Length guard: if delta is larger than a compact full refresh, emit `<memory-refresh>` instead.
        const fullRefreshParts: string[] = [
          `<memory-refresh epoch="${params.currentEpoch}">`,
          ...(liveById.size > 0
            ? [
                'Current active essential memories (supersedes earlier frozen memories):',
                ...[...liveById.values()]
                  .sort(
                    (a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id),
                  )
                  .map((item) => formatPromptMemoryLine(item)),
              ]
            : ['No active essential memories (disregard earlier frozen memories).']),
          `Active count: ${liveById.size} essential, ${params.liveSearchableCount} searchable.`,
          '</memory-refresh>',
        ];
        const fullRefreshText = fullRefreshParts.join('\n');

        const useDelta = !hadNoPriorMemory && deltaText.length <= fullRefreshText.length;
        const chosen = useDelta ? deltaText : fullRefreshText;
        const closingTag = useDelta ? '</memory-delta>' : '</memory-refresh>';
        const injectedItems = useDelta
          ? [...addedOrUpdated.values()].sort(
              (a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id),
            )
          : [...liveById.values()].sort(
              (a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id),
            );
        for (const item of injectedItems) {
          deltaMemoryIds.push(item.id);
        }
        lines.push(
          chosen.length <= MAX_DELTA_BLOCK_CHARS
            ? chosen
            : `${chosen.slice(0, MAX_DELTA_BLOCK_CHARS - 64)}\n(truncated; call memory_list or memory_search for full details)\n${closingTag}`,
        );
      }
    }
  }

  if (
    params.profileAllowed &&
    params.userProfile &&
    params.userProfile.version !== (params.watermarkProfileVersion ?? 0)
  ) {
    const renderedUpdate = formatUserProfilePromptText(params.userProfile);
    if (renderedUpdate) {
      lines.push(`Updated global user profile:\n${renderedUpdate.slice(0, 1000)}`);
    } else {
      lines.push('Updated global user profile: cleared (disregard previously injected global user profile).');
    }
  }

  return { lines, deltaCount, dateChanged, deltaMemoryIds };
}
