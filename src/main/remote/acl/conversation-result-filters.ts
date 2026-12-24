import type { Data, Item } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { canCallerMutateBotMemory } from './grants';
import type { RpcResultFilterSpec } from './result-filters';

function sanitizeCrossEngineRewind(value: unknown): { crossed: boolean; priorTurnCount?: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return {
    crossed: raw.crossed === true,
    ...(typeof raw.priorTurnCount === 'number' ? { priorTurnCount: raw.priorTurnCount } : {}),
  };
}

/**
 * Result filters for conversation delete/rewind/editAndResend payloads so
 * non-owners never see owner-only memory IDs, unreadable schedule IDs, or
 * internal cross-engine model/connection identifiers.
 */
export function createConversationRewindResultFilters(): Readonly<Record<string, RpcResultFilterSpec>> {
  const filterCrossEngineResult: RpcResultFilterSpec['filter'] = (_ctx, _policy, _input, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const raw = value as Record<string, unknown>;
    const sanitized = sanitizeCrossEngineRewind(raw.crossEngineRewind);
    if (!sanitized) return value;
    return { ...raw, crossEngineRewind: sanitized };
  };

  return {
    'conversations.deletePreview': {
      filter: (ctx, policy, input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const botId = ctx.readBotId(input);
        const raw = value as Record<string, unknown>;
        const memoryIds =
          botId && canCallerMutateBotMemory(policy, botId) && Array.isArray(raw.memoryIds) ? raw.memoryIds : [];
        const scheduleIds =
          policy.flows.canToggleSchedules && Array.isArray(raw.scheduleIds)
            ? raw.scheduleIds.filter((sid) => {
                if (typeof sid !== 'string' || !sid.trim()) return false;
                const rule = ctx.store.get<Item & Data>(STORE_TABLES.schedules, sid.trim());
                return Boolean(rule && !rule.deleted && ctx.isScheduleReadable(policy, rule));
              })
            : [];
        return { ...raw, memoryIds, scheduleIds };
      },
    },

    'conversations.rewindPreview': {
      filter: (ctx, policy, input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const botId = ctx.readBotId(input);
        const raw = value as Record<string, unknown>;
        const canMutateMemory = Boolean(botId && canCallerMutateBotMemory(policy, botId));
        const sanitizedCrossEngine = sanitizeCrossEngineRewind(raw.crossEngineRewind);
        return {
          ...raw,
          ...(canMutateMemory ? {} : { affectedMemoryIds: [], affectedCandidateIds: [] }),
          ...(sanitizedCrossEngine ? { crossEngineRewind: sanitizedCrossEngine } : {}),
        };
      },
    },

    'conversations.rewindCommit': { filter: filterCrossEngineResult },

    'conversations.editAndResend': { filter: filterCrossEngineResult },
  };
}
