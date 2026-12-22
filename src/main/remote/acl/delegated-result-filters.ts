import { canReadMemoryRecord } from './grants';
import type { RpcResultFilterSpec } from './result-filters';

/**
 * Result filters for member-isolated memories, delegated skill listings, and
 * delegated read-only host overview snapshots.
 */
export function createDelegatedRpcResultFilters(): Readonly<Record<string, RpcResultFilterSpec>> {
  const filterMemoryRow = (
    policy: Parameters<RpcResultFilterSpec['filter']>[1],
    botId: string,
    row: unknown,
  ): boolean =>
    Boolean(
      row &&
        typeof row === 'object' &&
        canReadMemoryRecord(policy, botId, row as { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }),
    );

  return {
    'memory.list': {
      filter: (ctx, policy, input, value) => {
        const botId = ctx.readBotId(input);
        if (!botId) return value;
        if (Array.isArray(value)) return value.filter((r) => filterMemoryRow(policy, botId, r));
        if (value && typeof value === 'object') {
          const obj = value as { items?: unknown[]; essentialItems?: unknown[]; [key: string]: unknown };
          const next: Record<string, unknown> = { ...obj };
          if (Array.isArray(obj.items)) next.items = obj.items.filter((r) => filterMemoryRow(policy, botId, r));
          if (Array.isArray(obj.essentialItems)) {
            next.essentialItems = obj.essentialItems.filter((r) => filterMemoryRow(policy, botId, r));
          }
          return next;
        }
        return value;
      },
    },

    'memory.search': {
      filter: (ctx, policy, input, value) => {
        const botId = ctx.readBotId(input);
        if (!botId) return value;
        if (Array.isArray(value)) return value.filter((r) => filterMemoryRow(policy, botId, r));
        if (value && typeof value === 'object') {
          const obj = value as { items?: unknown[]; [key: string]: unknown };
          if (Array.isArray(obj.items)) {
            return { ...obj, items: obj.items.filter((r) => filterMemoryRow(policy, botId, r)) };
          }
        }
        return value;
      },
    },

    'skills.listForExecutor': {
      filter: (_ctx, _policy, _input, value) => {
        if (!Array.isArray(value)) return value;
        // Never expose host filesystem paths (`path`, `root`) to non-owners.
        return value.map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
          const { path: _p, root: _r, ...safe } = item as Record<string, unknown>;
          return safe;
        });
      },
    },

    'settings.getOverview': {
      filter: (_ctx, _policy, _input, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        // Strict allowlist projection for non-owners granted `allowHostUpdates`:
        // never leak owner schedule names, host spend (`usage7d`), provider models, channels, or attention alerts.
        const raw = value as Record<string, unknown>;
        return {
          generatedAt: raw.generatedAt,
          hostScope: raw.hostScope,
          updates: raw.updates,
          attention: [],
        };
      },
    },
  };
}
