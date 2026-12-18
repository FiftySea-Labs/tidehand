/**
 * Model-facing avatar input contract and normalization helpers for BOT lifecycle tools
 * (`create_bot`, `update_bot`). Keeps internal storage versioning (`version: 2`) out of
 * LLM schemas while preserving backward compatibility for callers echoing `get_bot` output.
 */

import {
  AVATAR_TONE_IDS,
  isAvatarPreset,
  normalizeAvatarTone,
  normalizeEntityAvatarConfig,
  type AvatarToneId,
  type EntityAvatarConfig,
} from '@tidehand/avatar-kit';
import { z } from 'zod';
import { HostError, type Data } from '../../../shared/host';

export const avatarToneSchema = z.enum(AVATAR_TONE_IDS as unknown as [AvatarToneId, ...AvatarToneId[]]);

const presetIdHelp =
  'BOT preset ID (e.g. breaker). List IDs via app_capabilities({scope:"help",capabilityId:"entity-avatars"}).';

export const botAvatarConfigSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('preset'),
    id: z
      .string()
      .refine((id) => isAvatarPreset(id, 'bot'), presetIdHelp)
      .describe(presetIdHelp),
  }),
  z.strictObject({
    kind: z.literal('emoji'),
    emoji: z.string().trim().min(1).max(16),
    tone: avatarToneSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('initials'),
    tone: avatarToneSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('image'),
    assetId: z.string().regex(/^[0-9a-f]{64}$/),
    mimeType: z.enum(['image/webp', 'image/png', 'image/jpeg']),
    tone: avatarToneSchema.optional(),
  }),
]);

export type BotAvatarToolInput = z.infer<typeof botAvatarConfigSchema>;

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes backward-compatible avatar input quirks before strict schema parsing:
 * - Strips compatible `avatar.version` (`2` or `"2"`) and rejects unsupported explicit versions.
 * - Drops redundant `tone` on `preset` avatars (presets always own their palette).
 * - Maps legacy tone aliases (`slate`/`forest`/`graphite`) onto the canonical 8 tones.
 */
export function prepareBotAvatarToolArgs(toolName: string, rawInput: unknown): unknown {
  let rootInput: unknown = rawInput;
  if (typeof rootInput === 'string' && rootInput.trim().startsWith('{')) {
    try {
      const parsedRoot = JSON.parse(rootInput.trim());
      if (isPlainRecord(parsedRoot)) rootInput = parsedRoot;
    } catch {
      return rawInput;
    }
  }
  if (!isPlainRecord(rootInput)) {
    return rawInput;
  }
  let nextInput: Data = rootInput;
  if (typeof rootInput.avatarColor === 'string') {
    const canonicalColor = normalizeAvatarTone(rootInput.avatarColor);
    if (canonicalColor && canonicalColor !== rootInput.avatarColor) {
      nextInput = { ...nextInput, avatarColor: canonicalColor };
    }
  }
  let avatar: unknown = nextInput.avatar;
  if (typeof avatar === 'string' && avatar.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(avatar.trim());
      if (isPlainRecord(parsed)) avatar = parsed;
    } catch {
      return nextInput;
    }
  }
  if (!isPlainRecord(avatar)) {
    return nextInput;
  }

  const nextAvatar: Data = { ...avatar };
  if (Object.hasOwn(nextAvatar, 'version') && nextAvatar.version !== undefined) {
    const rawVersion = nextAvatar.version;
    const isCompatibleV2 = rawVersion === 2 || (typeof rawVersion === 'string' && rawVersion.trim() === '2');
    if (!isCompatibleV2) {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName,
        field: 'avatar.version',
        reason: 'Omit avatar.version (the host manages avatar schema versioning automatically).',
        hint: 'Remove the "version" field from "avatar" and retry.',
      });
    }
    delete nextAvatar.version;
  }

  if (nextAvatar.kind === 'preset' && Object.hasOwn(nextAvatar, 'tone')) {
    delete nextAvatar.tone;
  } else if (typeof nextAvatar.tone === 'string') {
    const canonicalTone = normalizeAvatarTone(nextAvatar.tone);
    if (canonicalTone) nextAvatar.tone = canonicalTone;
  }

  return { ...nextInput, avatar: nextAvatar };
}

/**
 * Normalizes a validated model-facing `avatar` payload into a canonical persisted
 * `EntityAvatarConfig` (`version: 2` injected host-side; optional `tone` resolved
 * from fallback tone). Translates domain rejections (such as multi-grapheme emoji
 * strings) into structured `INVALID_TOOL_ARGUMENTS` errors.
 */
export function normalizeBotAvatarToolInput(
  toolName: string,
  avatar: BotAvatarToolInput,
  fallbackTone: AvatarToneId,
): EntityAvatarConfig {
  const candidate =
    avatar.kind === 'preset'
      ? { kind: 'preset', id: avatar.id, tone: fallbackTone }
      : { ...avatar, version: 2, tone: avatar.tone ?? fallbackTone };

  try {
    const normalized = normalizeEntityAvatarConfig(candidate, 'bot');
    if (normalized) return normalized;
  } catch {
    // Fall through to structured tool argument error below.
  }

  const field = avatar.kind === 'emoji' ? 'avatar.emoji' : 'avatar';
  const reason =
    avatar.kind === 'emoji'
      ? 'Avatar emoji must be a single printable grapheme (e.g. "🦊" or "💻").'
      : 'Invalid BOT avatar configuration.';
  throw new HostError('INVALID_TOOL_ARGUMENTS', {
    toolName,
    field,
    reason,
    hint:
      avatar.kind === 'emoji'
        ? 'Pass a single emoji character in avatar.emoji or omit avatar for automatic preset assignment.'
        : 'Pass a valid preset id, single emoji, initials, or image assetId, or omit avatar for automatic assignment.',
  });
}
