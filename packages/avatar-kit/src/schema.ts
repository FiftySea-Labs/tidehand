/** Shared avatar validation for trusted edits, persisted data, and remote snapshots. */
import { avatarPresets, isAvatarPreset, presetAvatar } from './presets';
import { type AvatarToneId, normalizeAvatarTone } from './tones';

export type AvatarEntityKind = 'bot' | 'flow';
export type AvatarImageMimeType = 'image/webp' | 'image/png' | 'image/jpeg';

export type EntityAvatarConfig =
  | { kind: 'preset'; id: string; tone: AvatarToneId }
  | { kind: 'emoji'; version: 2; emoji: string; tone: AvatarToneId }
  | { kind: 'initials'; version: 2; tone: AvatarToneId }
  | { kind: 'image'; version: 2; assetId: string; mimeType: AvatarImageMimeType; tone: AvatarToneId };

export interface FlowAvatarHints {
  hasSchedule?: boolean;
  allowShell?: boolean;
  allowWebSearch?: boolean;
  isDag?: boolean;
}

const VALID_IMAGE_MIMES = new Set<string>(['image/webp', 'image/png', 'image/jpeg']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Deterministic 32-bit FNV-1a hash for stable cross-platform defaults. */
export function fnv1aHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Fallback single-grapheme validator for JS runtimes without `Intl.Segmenter`
 * (notably React Native Hermes): accepts one printable character with optional
 * combining marks, a regional-indicator flag pair, a keycap sequence, or a single
 * ZWJ / skin-tone / variation-selector / tag emoji sequence, while rejecting
 * multi-character prose, multiple separate emojis, or control characters.
 */
const FALLBACK_LEADING_GRAPHEME_RE =
  /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?(?:[\u{E0020}-\u{E007E}]+\u{E007F})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?)*|[^\s\p{M}]\p{M}*)/u;

/**
 * Validates that a string contains exactly one printable grapheme cluster
 * (supporting multi-codepoint emoji sequences across V8 and React Native Hermes
 * while rejecting control characters or multi-character prose).
 */
export function isSingleGrapheme(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.trim() !== value) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const iter = segmenter.segment(value)[Symbol.iterator]();
    const first = iter.next();
    if (first.done) return false;
    return iter.next().done === true;
  }
  return value.length <= 32 && FALLBACK_LEADING_GRAPHEME_RE.exec(value)?.[0] === value;
}

/** Extracts a clean uppercase initial for `initials` avatars or image loading fallback. */
export function entityInitial(name?: string, fallback = 'T'): string {
  const trimmed = name?.trim();
  if (!trimmed) return fallback;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const first = segmenter.segment(trimmed)[Symbol.iterator]().next();
    if (!first.done && first.value.segment) {
      return first.value.segment.toUpperCase();
    }
  }
  const matched = FALLBACK_LEADING_GRAPHEME_RE.exec(trimmed)?.[0];
  if (matched) return matched.toUpperCase();
  return Array.from(trimmed)[0]?.toUpperCase() ?? fallback;
}

/**
 * Validates and normalizes an untrusted `EntityAvatarConfig` payload.
 * Returns `undefined` if input is nullish; throws an Error with message `INVALID_AVATAR`
 * when an explicit object is malformed.
 */
export function normalizeEntityAvatarConfig(
  raw: unknown,
  entityKind: AvatarEntityKind,
): EntityAvatarConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('INVALID_AVATAR');
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  const tone = normalizeAvatarTone(obj.tone);
  if (!tone) throw new Error('INVALID_AVATAR');

  if (kind === 'preset') {
    if (!isAvatarPreset(obj.id, entityKind)) throw new Error('INVALID_AVATAR');
    // Presets own their colors. Never trust a client-supplied tone override.
    return presetAvatar(obj.id);
  }
  if (obj.version !== 2) throw new Error('INVALID_AVATAR');

  switch (kind) {
    case 'emoji': {
      if (!isSingleGrapheme(obj.emoji)) throw new Error('INVALID_AVATAR');
      return { kind: 'emoji', version: 2, emoji: obj.emoji, tone };
    }
    case 'initials': {
      return { kind: 'initials', version: 2, tone };
    }
    case 'image': {
      if (
        typeof obj.assetId !== 'string' ||
        !SHA256_HEX_RE.test(obj.assetId) ||
        typeof obj.mimeType !== 'string' ||
        !VALID_IMAGE_MIMES.has(obj.mimeType)
      ) {
        throw new Error('INVALID_AVATAR');
      }
      return {
        kind: 'image',
        version: 2,
        assetId: obj.assetId,
        mimeType: obj.mimeType as AvatarImageMimeType,
        tone,
      };
    }
    default:
      throw new Error('INVALID_AVATAR');
  }
}

/** Old IDs, hints, and color aliases never change the reset appearance. */
export function resolveDefaultBotAvatar(_botId: string, _legacyColor?: string | null) {
  return presetAvatar('breaker');
}

export function resolveDefaultFlowAvatar(_flowId: string, _hints?: FlowAvatarHints) {
  return presetAvatar('sequence');
}

/** Only the read path may recover from an unsupported or corrupt stored value. */
function readAvatar(raw: unknown, entity: AvatarEntityKind): EntityAvatarConfig {
  if (raw != null) {
    try {
      const current = normalizeEntityAvatarConfig(raw, entity);
      if (current) return current;
    } catch {
      // Obsolete images must never reach the asset resolver.
    }
  }
  return entity === 'bot' ? resolveDefaultBotAvatar('') : resolveDefaultFlowAvatar('');
}

export function resolveBotAvatar(bot: {
  id: string;
  avatarColor?: string | null;
  avatar?: unknown;
}): EntityAvatarConfig {
  return readAvatar(bot.avatar, 'bot');
}

export function resolveFlowAvatar(
  flow: {
    id: string;
    avatar?: unknown;
    allowShell?: boolean;
    allowWebSearch?: boolean;
    executionMode?: string;
    edges?: readonly unknown[];
  },
  _hints?: FlowAvatarHints,
): EntityAvatarConfig {
  return readAvatar(flow.avatar, 'flow');
}

/** Choose inside the host save transaction. Catalog order breaks ties after all presets are taken. */
export function allocateAvatarPreset(entity: AvatarEntityKind, existing: readonly { avatar?: unknown }[]) {
  const counts = new Map<string, number>();
  for (const row of existing) {
    const avatar = readAvatar(row.avatar, entity);
    if (avatar.kind === 'preset') counts.set(avatar.id, (counts.get(avatar.id) ?? 0) + 1);
  }
  let best = entity === 'bot' ? 'breaker' : 'sequence';
  let fewest = Infinity;
  for (const { id } of avatarPresets(entity, 'default')) {
    const count = counts.get(id) ?? 0;
    if (count < fewest) {
      best = id;
      fewest = count;
      if (!count) break;
    }
  }
  return presetAvatar(best);
}
