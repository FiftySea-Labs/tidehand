import { isDeepStrictEqual } from 'node:util';
import {
  resolveBotAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  resolveFlowAvatar,
  type AvatarEntityKind,
  type EntityAvatarConfig,
} from '@tidehand/avatar-kit';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

/**
 * Keep the current entity records canonical for every host reader, including
 * direct storage queries. Leave history, semantic versions, timestamps and
 * image files untouched. The configuration itself makes the migration idempotent.
 */
export function migrateEntityAvatars(store: Store, entity: AvatarEntityKind): void {
  const table = entity === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows;
  const resolveAvatar = entity === 'bot' ? resolveBotAvatar : resolveFlowAvatar;
  const updates: Item[] = [];
  for (const row of store.list<Item>(table)) {
    const avatar = resolveAvatar(row);
    if (!isDeepStrictEqual(row.avatar, avatar)) {
      updates.push({ ...row, avatar, ...(entity === 'bot' ? { avatarColor: avatar.tone } : {}) });
    }
  }
  if (updates.length)
    store.transaction(() => {
      for (const row of updates) store.put(table, row);
    });
}

/** Portable packages cannot reference a host-local image by its content hash. */
export function portableAvatar(entity: AvatarEntityKind, raw: unknown): EntityAvatarConfig {
  const source = { id: '', avatar: raw };
  if (entity === 'bot') {
    const avatar = resolveBotAvatar(source);
    return avatar.kind === 'image' ? resolveDefaultBotAvatar('') : avatar;
  }
  const avatar = resolveFlowAvatar(source);
  return avatar.kind === 'image' ? resolveDefaultFlowAvatar('') : avatar;
}
