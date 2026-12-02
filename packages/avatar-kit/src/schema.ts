/**
 * Structured avatar configuration schema, validation, and deterministic default
 * derivation for TideHand BOTs and Flows.
 */

import {
  FLOW_SYMBOL_IDS,
  type FlowSymbolId,
  isFlowSymbolId,
  isPixelShapeId,
  isTidekinShapeId,
  type PixelShapeId,
  TIDEKIN_SHAPE_IDS,
  type TidekinShapeId,
} from './catalog';
import { AVATAR_TONE_IDS, type AvatarToneId, normalizeAvatarTone } from './tones';

export type AvatarEntityKind = 'bot' | 'flow';
export type TidekinExpressionId = 'calm' | 'happy' | 'curious';
export type AvatarImageMimeType = 'image/webp' | 'image/png' | 'image/jpeg';

export type EntityAvatarConfig =
  | {
      kind: 'tidekin';
      shape: TidekinShapeId;
      tone: AvatarToneId;
      expression?: TidekinExpressionId;
    }
  | {
      kind: 'pixel';
      shape: PixelShapeId;
      tone: AvatarToneId;
    }
  | {
      kind: 'symbol';
      symbol: FlowSymbolId;
      tone: AvatarToneId;
    }
  | {
      kind: 'emoji';
      emoji: string;
      tone: AvatarToneId;
    }
  | {
      kind: 'initials';
      tone: AvatarToneId;
    }
  | {
      kind: 'image';
      assetId: string;
      mimeType: AvatarImageMimeType;
      tone: AvatarToneId;
    };

export interface FlowAvatarHints {
  hasSchedule?: boolean;
  allowShell?: boolean;
  allowWebSearch?: boolean;
  isDag?: boolean;
}

const VALID_IMAGE_MIMES = new Set<string>(['image/webp', 'image/png', 'image/jpeg']);
const VALID_EXPRESSIONS = new Set<string>(['calm', 'happy', 'curious']);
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
 * Validates that a string contains exactly one printable grapheme cluster
 * (supporting multi-codepoint emoji sequences while rejecting control characters
 * or multi-character prose).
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
  return [...value].length === 1;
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
  return trimmed.slice(0, 1).toUpperCase();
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

  switch (kind) {
    case 'tidekin': {
      if (entityKind !== 'bot' || !isTidekinShapeId(obj.shape)) throw new Error('INVALID_AVATAR');
      const expression =
        obj.expression === undefined
          ? undefined
          : typeof obj.expression === 'string' && VALID_EXPRESSIONS.has(obj.expression)
            ? (obj.expression as TidekinExpressionId)
            : null;
      if (expression === null) throw new Error('INVALID_AVATAR');
      return expression
        ? { kind: 'tidekin', shape: obj.shape, tone, expression }
        : { kind: 'tidekin', shape: obj.shape, tone };
    }
    case 'pixel': {
      if (entityKind !== 'bot' || !isPixelShapeId(obj.shape)) throw new Error('INVALID_AVATAR');
      return { kind: 'pixel', shape: obj.shape, tone };
    }
    case 'symbol': {
      if (!isFlowSymbolId(obj.symbol)) throw new Error('INVALID_AVATAR');
      return { kind: 'symbol', symbol: obj.symbol, tone };
    }
    case 'emoji': {
      if (!isSingleGrapheme(obj.emoji)) throw new Error('INVALID_AVATAR');
      return { kind: 'emoji', emoji: obj.emoji, tone };
    }
    case 'initials': {
      return { kind: 'initials', tone };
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
        assetId: obj.assetId,
        mimeType: obj.mimeType as AvatarImageMimeType,
        tone,
      };
    }
    default:
      throw new Error('INVALID_AVATAR');
  }
}

/** Curated signature defaults for TideHand's built-in starter BOTs. */
const BUILTIN_BOT_DEFAULTS: Readonly<Record<string, { shape: TidekinShapeId; tone: AvatarToneId }>> = {
  harbor: { shape: 'tide', tone: 'coral' },
  atlas: { shape: 'owl', tone: 'cobalt' },
  quill: { shape: 'sprout', tone: 'sage' },
};

/**
 * Deterministically assigns a Tidekin companion shape and tone for any BOT ID
 * so desktop, mobile, and remote clients always render the exact same identity.
 */
export function resolveDefaultBotAvatar(
  botId: string,
  legacyColor?: string | null,
): Extract<EntityAvatarConfig, { kind: 'tidekin' }> {
  const builtin = BUILTIN_BOT_DEFAULTS[botId];
  const explicitTone = normalizeAvatarTone(legacyColor);
  if (builtin) {
    return {
      kind: 'tidekin',
      shape: builtin.shape,
      tone: explicitTone ?? builtin.tone,
    };
  }
  const shapeIdx = fnv1aHash(`${botId}:shape`) % TIDEKIN_SHAPE_IDS.length;
  const toneIdx = fnv1aHash(`${botId}:tone`) % AVATAR_TONE_IDS.length;
  return {
    kind: 'tidekin',
    shape: TIDEKIN_SHAPE_IDS[shapeIdx] ?? 'pebble',
    tone: explicitTone ?? AVATAR_TONE_IDS[toneIdx] ?? 'coral',
  };
}

/**
 * Resolves a concrete avatar config for a BOT, safely falling back to its
 * deterministic Tidekin default if `avatar` is unset or malformed.
 */
export function resolveBotAvatar(bot: {
  id: string;
  avatarColor?: string | null;
  avatar?: EntityAvatarConfig | null;
}): EntityAvatarConfig {
  if (bot.avatar) {
    try {
      const normalized = normalizeEntityAvatarConfig(bot.avatar, 'bot');
      if (normalized) return normalized;
    } catch {
      // Fall through to deterministic default.
    }
  }
  return resolveDefaultBotAvatar(bot.id, bot.avatarColor);
}

/**
 * Deterministically assigns an engineering symbol and tone for a Flow, using
 * lightweight workflow hints when present.
 */
export function resolveDefaultFlowAvatar(
  flowId: string,
  hints?: FlowAvatarHints,
): Extract<EntityAvatarConfig, { kind: 'symbol' }> {
  const toneIdx = fnv1aHash(`flow:${flowId}:tone`) % AVATAR_TONE_IDS.length;
  let symbol: FlowSymbolId;
  if (hints?.hasSchedule) {
    symbol = 'clock';
  } else if (hints?.allowShell) {
    symbol = 'terminal';
  } else if (hints?.isDag) {
    symbol = 'workflow';
  } else if (hints?.allowWebSearch) {
    symbol = 'globe';
  } else {
    const symbolIdx = fnv1aHash(`flow:${flowId}:symbol`) % FLOW_SYMBOL_IDS.length;
    symbol = FLOW_SYMBOL_IDS[symbolIdx] ?? 'workflow';
  }
  return {
    kind: 'symbol',
    symbol,
    tone: AVATAR_TONE_IDS[toneIdx] ?? 'cobalt',
  };
}

/**
 * Resolves a concrete avatar config for a Flow, safely falling back to its
 * deterministic engineering badge default if `avatar` is unset or malformed.
 */
export function resolveFlowAvatar(
  flow: {
    id: string;
    avatar?: EntityAvatarConfig | null;
    allowShell?: boolean;
    allowWebSearch?: boolean;
    executionMode?: string;
    edges?: readonly unknown[];
  },
  hints?: FlowAvatarHints,
): EntityAvatarConfig {
  if (flow.avatar) {
    try {
      const normalized = normalizeEntityAvatarConfig(flow.avatar, 'flow');
      if (normalized) return normalized;
    } catch {
      // Fall through to deterministic default.
    }
  }
  return resolveDefaultFlowAvatar(flow.id, {
    hasSchedule: hints?.hasSchedule,
    allowShell: hints?.allowShell ?? flow.allowShell,
    allowWebSearch: hints?.allowWebSearch ?? flow.allowWebSearch,
    isDag: hints?.isDag ?? (flow.executionMode === 'dag' || (flow.edges?.length ?? 0) > 0),
  });
}
