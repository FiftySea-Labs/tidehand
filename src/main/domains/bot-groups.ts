import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineTypedHandler, HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import type { Bot } from './bots';
import { optionalText, text, version } from './common';

export const BOT_GROUPS_TABLE = STORE_TABLES.bot_groups;
export const SIDEBAR_PREFS_TABLE = STORE_TABLES.sidebar_prefs;

const MAX_BOT_GROUPS = 50;
const MAX_GROUP_NAME_CHARS = 40;
const MAX_SIDEBAR_PINS = 20;
const MAX_ITEM_ORDER = 500;

export type SidebarItemKind = 'bot' | 'group' | 'flow' | 'project';
export type SidebarGroupMemberKind = 'bot' | 'group';
export type SidebarSortMode = 'recent' | 'manual';

export interface SidebarItemRef {
  kind: SidebarItemKind;
  id: string;
}

export interface BotGroup extends Item {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface SidebarPreferences extends Item {
  id: string; // principalId ('owner' | 'member:<uuid>')
  version: number;
  sortMode: SidebarSortMode;
  pins: SidebarItemRef[];
  itemOrder: SidebarItemRef[];
  updatedAt: number;
}

type LegacyDesktopSettings = Item & {
  sidebarPins?: Array<{ kind?: string; id?: string }>;
};

type GroupChatLike = Item & {
  version?: number;
  groupId?: string;
  updatedAt?: number;
};

function parseItemRef(raw: unknown, allowFlow: boolean): SidebarItemRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_INPUT', { field: 'ref' });
  }
  const obj = raw as Data;
  const kind = obj.kind;
  const validKind = allowFlow
    ? kind === 'bot' || kind === 'group' || kind === 'flow' || kind === 'project'
    : kind === 'bot' || kind === 'group';
  if (!validKind) throw new HostError('INVALID_INPUT', { field: 'kind' });
  const id = text(obj.id, 'id', 200);
  return { kind: kind as SidebarItemKind, id };
}

function normalizeRefList(raw: unknown, limit: number): SidebarItemRef[] {
  if (!Array.isArray(raw)) throw new HostError('INVALID_INPUT');
  const seen = new Set<string>();
  const out: SidebarItemRef[] = [];
  for (const entry of raw) {
    const parsed = parseItemRef(entry, true);
    const key = `${parsed.kind}:${parsed.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= limit) break;
  }
  return out;
}

function resolvePrincipalId(input: Data): string {
  const origin = input.origin as Data | undefined;
  const fromOrigin = origin && typeof origin.principalId === 'string' ? origin.principalId.trim() : '';
  return fromOrigin || OWNER_PRINCIPAL_ID;
}

function normalizeGroupName(raw: unknown): string {
  const value = text(raw, 'name', MAX_GROUP_NAME_CHARS).replace(/\s+/g, ' ').trim();
  if (!value) throw new HostError('INVALID_FIELD', { field: 'name' });
  return value;
}

/**
 * Flat single-level BOT grouping & Host-synced per-principal sidebar preferences (P0-A).
 *
 * Groups act strictly as pure sidebar organization containers covering both 1:1 BOTs and
 * multi-BOT Group Chats. Deleting a group never deletes members — they return cleanly to Ungrouped.
 */
export function createBotGroups(
  store: Store,
  hooks?: {
    onChanged?: () => void;
  },
) {
  function listGroups(): BotGroup[] {
    return store
      .list<BotGroup>(BOT_GROUPS_TABLE)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  function getGroup(id: string): BotGroup {
    const found = store.get<BotGroup>(BOT_GROUPS_TABLE, id);
    if (!found) throw new HostError('BOT_GROUP_NOT_FOUND');
    return found;
  }

  function assertUniqueName(name: string, excludeId?: string) {
    const folded = name.toLocaleLowerCase();
    const conflict = store
      .list<BotGroup>(BOT_GROUPS_TABLE)
      .some((row) => row.id !== excludeId && row.name.toLocaleLowerCase() === folded);
    if (conflict) throw new HostError('BOT_GROUP_NAME_EXISTS', { name });
  }

  function assignMemberToGroup(ref: { kind: SidebarGroupMemberKind; id: string }, groupId: string | undefined) {
    if (ref.kind === 'bot') {
      const bot = store.get<Bot>(STORE_TABLES.bots, ref.id);
      if (!bot) throw new HostError('BOT_NOT_FOUND');
      const next: Bot = {
        ...bot,
        version: bot.version + 1,
        updatedAt: Date.now(),
      };
      if (groupId) next.groupId = groupId;
      else delete next.groupId;
      store.put<Bot>(STORE_TABLES.bots, next);
      return;
    }
    const groupChat = store.get<GroupChatLike>(STORE_TABLES.group_chats, ref.id);
    if (!groupChat) throw new HostError('GROUP_NOT_FOUND');
    const next: GroupChatLike = {
      ...groupChat,
      version: (groupChat.version ?? 0) + 1,
      updatedAt: Date.now(),
    };
    if (groupId) next.groupId = groupId;
    else delete next.groupId;
    store.put<GroupChatLike>(STORE_TABLES.group_chats, next);
  }

  function getSidebarPrefs(principalId: string): SidebarPreferences {
    const existing = store.get<SidebarPreferences>(SIDEBAR_PREFS_TABLE, principalId);
    if (existing) {
      return {
        ...existing,
        sortMode: existing.sortMode === 'manual' ? 'manual' : 'recent',
        pins: Array.isArray(existing.pins) ? existing.pins : [],
        itemOrder: Array.isArray(existing.itemOrder) ? existing.itemOrder : [],
      };
    }

    // One-time seamless migration of legacy desktop `settings.sidebarPins` into owner's synced prefs.
    const migratedPins: SidebarItemRef[] = [];
    if (principalId === OWNER_PRINCIPAL_ID) {
      const legacy = store.get<LegacyDesktopSettings>(STORE_TABLES.settings, 'desktop');
      const seen = new Set<string>();
      for (const entry of legacy?.sidebarPins ?? []) {
        const normalizedKind = entry.kind === 'task' ? 'flow' : entry.kind;
        if (
          (normalizedKind === 'bot' || normalizedKind === 'flow') &&
          typeof entry.id === 'string' &&
          entry.id.trim()
        ) {
          const id = entry.id.trim();
          const key = `${normalizedKind}:${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          migratedPins.push({ kind: normalizedKind, id });
          if (migratedPins.length >= MAX_SIDEBAR_PINS) break;
        }
      }
    }

    const created: SidebarPreferences = {
      id: principalId,
      version: 1,
      sortMode: 'recent',
      pins: migratedPins,
      itemOrder: [],
      updatedAt: Date.now(),
    };
    if (migratedPins.length > 0) {
      return store.put<SidebarPreferences>(SIDEBAR_PREFS_TABLE, created);
    }
    return created;
  }

  const createGroupInputSchema = z.object({
    name: z.unknown(),
    initialMembers: z.array(z.unknown()).nullish(),
  });
  const renameGroupInputSchema = z.object({
    id: z.unknown().optional(),
    groupId: z.unknown().optional(),
    name: z.unknown(),
    expectedVersion: z.unknown().optional(),
  });

  const handlers: Handlers = {
    'botGroups.list': defineTypedHandler<Data, BotGroup[]>(() => listGroups()),

    'botGroups.create': defineTypedHandler(
      (input) => {
        const name = normalizeGroupName(input.name);
        const initialMembers = Array.isArray(input.initialMembers)
          ? input.initialMembers.map(
              (entry) => parseItemRef(entry, false) as { kind: SidebarGroupMemberKind; id: string },
            )
          : [];
        const created = store.transaction(() => {
          const current = listGroups();
          if (current.length >= MAX_BOT_GROUPS) {
            throw new HostError('BOT_GROUP_LIMIT_EXCEEDED', { max: MAX_BOT_GROUPS });
          }
          assertUniqueName(name);
          const now = Date.now();
          const maxOrder = current.reduce((acc, row) => Math.max(acc, row.order), -1);
          const group: BotGroup = {
            id: `grp_${randomUUID()}`,
            version: 1,
            name,
            order: maxOrder + 1,
            createdAt: now,
            updatedAt: now,
          };
          store.put<BotGroup>(BOT_GROUPS_TABLE, group);
          for (const member of initialMembers) {
            assignMemberToGroup(member, group.id);
          }
          return group;
        });
        hooks?.onChanged?.();
        return created;
      },
      { schema: createGroupInputSchema },
    ),

    'botGroups.rename': defineTypedHandler(
      (input) => {
        const groupId = text(input.id ?? input.groupId, 'groupId', 200);
        const name = normalizeGroupName(input.name);
        const updated = store.transaction(() => {
          const existing = getGroup(groupId);
          if (input.expectedVersion !== undefined) version(existing, input.expectedVersion);
          assertUniqueName(name, existing.id);
          return store.put<BotGroup>(BOT_GROUPS_TABLE, {
            ...existing,
            name,
            version: existing.version + 1,
            updatedAt: Date.now(),
          });
        });
        hooks?.onChanged?.();
        return updated;
      },
      { schema: renameGroupInputSchema },
    ),

    'botGroups.reorder': (input) => {
      if (!Array.isArray(input.orderedIds)) throw new HostError('INVALID_INPUT', { field: 'orderedIds' });
      const orderedIds = input.orderedIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
      const result = store.transaction(() => {
        const existing = listGroups();
        const byId = new Map(existing.map((row) => [row.id, row]));
        const nextSequence: BotGroup[] = [];
        const seen = new Set<string>();
        for (const id of orderedIds) {
          const found = byId.get(id);
          if (found && !seen.has(id)) {
            seen.add(id);
            nextSequence.push(found);
          }
        }
        for (const row of existing) {
          if (!seen.has(row.id)) nextSequence.push(row);
        }
        const now = Date.now();
        return nextSequence.map((row, index) =>
          row.order === index
            ? row
            : store.put<BotGroup>(BOT_GROUPS_TABLE, {
                ...row,
                order: index,
                version: row.version + 1,
                updatedAt: now,
              }),
        );
      });
      hooks?.onChanged?.();
      return result;
    },

    'botGroups.assign': (input) => {
      const ref = parseItemRef(
        input.ref ?? { kind: input.kind ?? 'bot', id: input.entityId ?? input.botId ?? input.groupChatId },
        false,
      ) as { kind: SidebarGroupMemberKind; id: string };
      const targetGroupId =
        input.groupId === null || input.groupId === '' ? undefined : optionalText(input.groupId, 'groupId', 200);
      store.transaction(() => {
        if (targetGroupId) getGroup(targetGroupId);
        assignMemberToGroup(ref, targetGroupId);
      });
      hooks?.onChanged?.();
      return { ok: true, ref, groupId: targetGroupId ?? null };
    },

    'botGroups.delete': (input) => {
      const groupId = text(input.id ?? input.groupId, 'groupId', 200);
      const removed = store.transaction(() => {
        const existing = getGroup(groupId);
        if (input.expectedVersion !== undefined) version(existing, input.expectedVersion);
        const now = Date.now();
        // Reset all member BOTs and Group Chats cleanly back to Ungrouped (zero data loss).
        for (const bot of store.list<Bot>(STORE_TABLES.bots)) {
          if (bot.groupId === groupId) {
            const next: Bot = { ...bot, version: bot.version + 1, updatedAt: now };
            delete next.groupId;
            store.put<Bot>(STORE_TABLES.bots, next);
          }
        }
        for (const chat of store.list<GroupChatLike>(STORE_TABLES.group_chats)) {
          if (chat.groupId === groupId) {
            const next: GroupChatLike = { ...chat, version: (chat.version ?? 0) + 1, updatedAt: now };
            delete next.groupId;
            store.put<GroupChatLike>(STORE_TABLES.group_chats, next);
          }
        }
        store.remove(BOT_GROUPS_TABLE, groupId);
        return { deleted: true, id: groupId };
      });
      hooks?.onChanged?.();
      return removed;
    },

    'sidebarPrefs.get': (input) => getSidebarPrefs(resolvePrincipalId(input)),

    'sidebarPrefs.togglePin': (input) => {
      const principalId = resolvePrincipalId(input);
      const ref = parseItemRef(input.ref ?? { kind: input.kind, id: input.id }, true);
      const next = store.transaction(() => {
        const current = getSidebarPrefs(principalId);
        const pins = [...current.pins];
        const idx = pins.findIndex((p) => p.kind === ref.kind && p.id === ref.id);
        if (idx >= 0) {
          pins.splice(idx, 1);
        } else {
          pins.unshift(ref);
          if (pins.length > MAX_SIDEBAR_PINS) pins.length = MAX_SIDEBAR_PINS;
        }
        return store.put<SidebarPreferences>(SIDEBAR_PREFS_TABLE, {
          ...current,
          pins,
          version: current.version + 1,
          updatedAt: Date.now(),
        });
      });
      hooks?.onChanged?.();
      return next;
    },

    'sidebarPrefs.setSortMode': (input) => {
      const principalId = resolvePrincipalId(input);
      const sortMode = input.sortMode;
      if (sortMode !== 'recent' && sortMode !== 'manual') {
        throw new HostError('INVALID_INPUT', { field: 'sortMode' });
      }
      const next = store.transaction(() => {
        const current = getSidebarPrefs(principalId);
        return store.put<SidebarPreferences>(SIDEBAR_PREFS_TABLE, {
          ...current,
          sortMode,
          version: current.version + 1,
          updatedAt: Date.now(),
        });
      });
      hooks?.onChanged?.();
      return next;
    },

    'sidebarPrefs.reorder': (input) => {
      const principalId = resolvePrincipalId(input);
      const itemOrder = input.itemOrder !== undefined ? normalizeRefList(input.itemOrder, MAX_ITEM_ORDER) : undefined;
      const pins = input.pins !== undefined ? normalizeRefList(input.pins, MAX_SIDEBAR_PINS) : undefined;
      if (!itemOrder && !pins) throw new HostError('INVALID_INPUT');
      const next = store.transaction(() => {
        const current = getSidebarPrefs(principalId);
        return store.put<SidebarPreferences>(SIDEBAR_PREFS_TABLE, {
          ...current,
          ...(itemOrder ? { itemOrder } : {}),
          ...(pins ? { pins } : {}),
          version: current.version + 1,
          updatedAt: Date.now(),
        });
      });
      hooks?.onChanged?.();
      return next;
    },
  };

  return {
    listGroups,
    getGroup,
    getSidebarPrefs,
    handlers,
  };
}

export type BotGroupsDomain = ReturnType<typeof createBotGroups>;
