import { randomUUID } from 'node:crypto';
import { defineTypedHandler, HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { optionalText, text, version } from './common';
import type { Flow } from './flows';

export const FLOW_GROUPS_TABLE = STORE_TABLES.flow_groups;

const MAX_FLOW_GROUPS = 50;
const MAX_GROUP_NAME_CHARS = 40;

export interface FlowGroup extends Item {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

function normalizeGroupName(raw: unknown): string {
  const value = text(raw, 'name', MAX_GROUP_NAME_CHARS).replace(/\s+/g, ' ').trim();
  if (!value) throw new HostError('INVALID_FIELD', { field: 'name' });
  return value;
}

/**
 * Flat single-level Flow grouping domain (`flow_groups`).
 *
 * Groups act strictly as sidebar organization containers for Flows, completely independent
 * from `bot_groups` so BOT and Flow tabs stay cleanly separated and older clients remain
 * backward-compatible via `flow-groups-v1` capability negotiation.
 * Assigning or ungrouping a Flow updates `flow.groupId` in place without bumping semantic
 * `flow_definition_versions` snapshots. Deleting a group never deletes Flows.
 */
export function createFlowGroups(
  store: Store,
  hooks?: {
    onChanged?: () => void;
  },
) {
  function listGroups(): FlowGroup[] {
    return store
      .list<FlowGroup>(FLOW_GROUPS_TABLE)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  function getGroup(id: string): FlowGroup {
    const found = store.get<FlowGroup>(FLOW_GROUPS_TABLE, id);
    if (!found) throw new HostError('FLOW_GROUP_NOT_FOUND');
    return found;
  }

  function assertUniqueName(name: string, excludeId?: string) {
    const folded = name.toLocaleLowerCase();
    const conflict = store
      .list<FlowGroup>(FLOW_GROUPS_TABLE)
      .some((row) => row.id !== excludeId && row.name.toLocaleLowerCase() === folded);
    if (conflict) throw new HostError('FLOW_GROUP_NAME_EXISTS', { name });
  }

  function assignFlowToGroup(flowId: string, groupId: string | undefined): Flow {
    const flow = store.get<Flow>(STORE_TABLES.flows, flowId);
    if (!flow) throw new HostError('FLOW_NOT_FOUND', { id: flowId });
    const next: Flow = {
      ...flow,
      updatedAt: Date.now(),
    };
    if (groupId) next.groupId = groupId;
    else delete next.groupId;
    return store.put<Flow>(STORE_TABLES.flows, next);
  }

  const handlers: Handlers = {
    'flowGroups.list': defineTypedHandler<Data, FlowGroup[]>(() => listGroups()),

    'flowGroups.create': (input: Data) => {
      const created = store.transaction(() => {
        const existing = listGroups();
        if (existing.length >= MAX_FLOW_GROUPS) {
          throw new HostError('FLOW_GROUP_LIMIT_REACHED', { max: MAX_FLOW_GROUPS });
        }
        const name = normalizeGroupName(input.name);
        assertUniqueName(name);
        const now = Date.now();
        const maxOrder = existing.reduce((acc, g) => Math.max(acc, g.order), -1);
        const group: FlowGroup = {
          id: `fgrp_${randomUUID().slice(0, 12)}`,
          version: 1,
          name,
          order: maxOrder + 1,
          createdAt: now,
          updatedAt: now,
        };
        store.put<FlowGroup>(FLOW_GROUPS_TABLE, group);
        const initialFlowIds = Array.isArray(input.initialFlowIds) ? input.initialFlowIds : [];
        for (const rawId of initialFlowIds) {
          const fid = optionalText(rawId, 'flowId', 200);
          if (fid) assignFlowToGroup(fid, group.id);
        }
        return group;
      });
      hooks?.onChanged?.();
      return created;
    },

    'flowGroups.rename': (input: Data) => {
      const updated = store.transaction(() => {
        const groupId = text(input.groupId ?? input.id, 'groupId', 200);
        const group = getGroup(groupId);
        if (input.expectedVersion !== undefined) {
          version(group, input.expectedVersion);
        }
        const name = normalizeGroupName(input.name);
        assertUniqueName(name, group.id);
        return store.put<FlowGroup>(FLOW_GROUPS_TABLE, {
          ...group,
          name,
          version: group.version + 1,
          updatedAt: Date.now(),
        });
      });
      hooks?.onChanged?.();
      return updated;
    },

    'flowGroups.reorder': (input: Data) => {
      const nextList = store.transaction(() => {
        if (!Array.isArray(input.groupIds)) throw new HostError('INVALID_INPUT', { field: 'groupIds' });
        const orderedIds = input.groupIds.map((entry) => text(entry, 'groupId', 200));
        const all = listGroups();
        const byId = new Map(all.map((g) => [g.id, g]));
        const seen = new Set<string>();
        const merged: FlowGroup[] = [];
        for (const id of orderedIds) {
          const found = byId.get(id);
          if (!found || seen.has(id)) continue;
          seen.add(id);
          merged.push(found);
        }
        for (const remaining of all) {
          if (!seen.has(remaining.id)) merged.push(remaining);
        }
        const now = Date.now();
        return merged.map((group, idx) => {
          if (group.order === idx) return group;
          return store.put<FlowGroup>(FLOW_GROUPS_TABLE, {
            ...group,
            order: idx,
            version: group.version + 1,
            updatedAt: now,
          });
        });
      });
      hooks?.onChanged?.();
      return nextList;
    },

    'flowGroups.assign': (input: Data) => {
      const flowId = text(input.flowId ?? input.id, 'flowId', 200);
      const rawGroupId = input.groupId;
      const groupId =
        rawGroupId === null || rawGroupId === undefined || rawGroupId === ''
          ? undefined
          : text(rawGroupId, 'groupId', 200);
      const updated = store.transaction(() => {
        if (groupId) getGroup(groupId);
        return assignFlowToGroup(flowId, groupId);
      });
      hooks?.onChanged?.();
      return { flowId: updated.id, groupId: updated.groupId ?? null };
    },

    'flowGroups.delete': (input: Data) => {
      const removed = store.transaction(() => {
        const groupId = text(input.groupId ?? input.id, 'groupId', 200);
        const group = getGroup(groupId);
        if (input.expectedVersion !== undefined) {
          version(group, input.expectedVersion);
        }
        const now = Date.now();
        let ungroupedCount = 0;
        for (const flow of store.list<Flow>(STORE_TABLES.flows)) {
          if (flow.groupId === group.id) {
            const next: Flow = { ...flow, updatedAt: now };
            delete next.groupId;
            store.put<Flow>(STORE_TABLES.flows, next);
            ungroupedCount++;
          }
        }
        store.remove(FLOW_GROUPS_TABLE, group.id);
        return { deleted: true, groupId: group.id, ungroupedCount };
      });
      hooks?.onChanged?.();
      return removed;
    },
  };

  return {
    list: listGroups,
    get: getGroup,
    handlers,
  };
}
