import {
  allocateAvatarPreset,
  type AvatarEntityKind,
  type EntityAvatarConfig,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { createMemo, createSignal } from 'solid-js';
import { createHostQuery } from '../../app/host';

interface AvatarOwner {
  id: string;
  avatar?: EntityAvatarConfig;
}

/** Preview host allocation without turning an untouched draft into an explicit choice. */
export function createAvatarDraft(entity: AvatarEntityKind, owner: () => AvatarOwner | undefined) {
  const [choice, select] = createSignal<EntityAvatarConfig>();
  const existing = createHostQuery<AvatarOwner[]>(entity === 'bot' ? 'bots.list' : 'flows.list', () =>
    owner() ? undefined : { includeArchived: true },
  );
  const value = createMemo(() => {
    const chosen = choice();
    if (chosen) return chosen;
    const current = owner();
    if (current) return entity === 'bot' ? resolveBotAvatar(current) : resolveFlowAvatar(current);
    const rows = existing.data();
    return allocateAvatarPreset(entity, Array.isArray(rows) ? rows : []);
  });
  return { value, select, choice };
}
