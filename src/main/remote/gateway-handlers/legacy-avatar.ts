import { normalizeAvatarTone, normalizeEntityAvatarConfig, type AvatarEntityKind } from '@tidehand/avatar-kit';
import type { Data } from '../../../shared/host';

const BOT_SHAPES = new Set([
  'tide',
  'pebble',
  'cat',
  'bear',
  'owl',
  'sprout',
  'cloud',
  'ghost',
  'robot',
  'drop',
  'hex',
  'star',
]);
const PIXEL_SHAPES = new Set(['px-cat', 'px-ghost', 'px-bear', 'px-sprout', 'px-bot', 'px-cloud']);
const FLOW_SYMBOLS = new Set([
  'workflow',
  'bolt',
  'clock',
  'terminal',
  'globe',
  'file',
  'mail',
  'database',
  'shield',
  'sparkles',
  'git',
  'checklist',
]);

// Old editors echo their fallback on every save, even when only the name changed.
// Discard only recognizable legacy values. Invalid input still reaches host validation.
function isLegacyAvatar(raw: unknown, entity: AvatarEntityKind): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.hasOwn(raw, 'version')) return false;
  const avatar = raw as Data;
  if (!normalizeAvatarTone(avatar.tone)) return false;
  switch (avatar.kind) {
    case 'tidekin':
      return (
        entity === 'bot' &&
        typeof avatar.shape === 'string' &&
        BOT_SHAPES.has(avatar.shape) &&
        (avatar.expression === undefined ||
          (typeof avatar.expression === 'string' && ['calm', 'happy', 'curious'].includes(avatar.expression)))
      );
    case 'pixel':
      return entity === 'bot' && typeof avatar.shape === 'string' && PIXEL_SHAPES.has(avatar.shape);
    case 'symbol':
      return entity === 'flow' && typeof avatar.symbol === 'string' && FLOW_SYMBOLS.has(avatar.symbol);
    case 'emoji':
    case 'initials':
    case 'image':
      try {
        return Boolean(normalizeEntityAvatarConfig({ ...avatar, version: 2 }, entity));
      } catch {
        return false;
      }
    default:
      return false;
  }
}

export function remoteAvatarFields(input: Data, entity: AvatarEntityKind): Data {
  if (isLegacyAvatar(input.avatar, entity)) return {};
  return {
    ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
    ...(entity === 'bot' && input.avatarColor !== undefined ? { avatarColor: input.avatarColor } : {}),
  };
}
