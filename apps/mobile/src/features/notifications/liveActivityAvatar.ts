import {
  AVATAR_TONE_PALETTES,
  avatarFrame,
  entityInitial,
  fnv1aHash,
  isAvatarToneId,
  type EntityAvatarConfig,
} from '@tidehand/avatar-kit';
import type { LiveActivityEntityKind } from '../../../modules/tidehand-live-activity';
import type { NativeNotificationAvatarEntry } from './notificationAvatarSync';

/** Shared LRU cap aligned across JS, iOS App Group, and Android `filesDir` caches. */
export const LIVE_ACTIVITY_AVATAR_CACHE_LIMIT = 48;

const SAFE_PRESET_ID_RE = /^[a-z0-9-]+$/;
const SAFE_ASSET_ID_RE = /^[0-9a-f]{64}$/;
const MAX_FILENAME_LENGTH = 48;

function resolveCanonicalTone(rawTone: string | undefined): string {
  const normalized = (rawTone || 'coral').trim().toLowerCase();
  return isAvatarToneId(normalized) ? normalized : 'coral';
}

interface OptionalPushSealLiveActivityModule {
  cacheLiveActivityAvatar?: (fileName: string, entry: NativeNotificationAvatarEntry) => Promise<string | null>;
}

let cachedPushSealModule: OptionalPushSealLiveActivityModule | null | undefined;

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function getPushSealNativeModule(): OptionalPushSealLiveActivityModule | null {
  if (cachedPushSealModule !== undefined) return cachedPushSealModule;
  if (!isReactNativeRuntime()) {
    cachedPushSealModule = null;
    return null;
  }
  try {
    // Lazy require keeps pure Node unit tests free of native Expo module bindings.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    cachedPushSealModule =
      requireOptionalNativeModule?.<OptionalPushSealLiveActivityModule>('TideHandPushSeal') ?? null;
  } catch {
    cachedPushSealModule = null;
  }
  return cachedPushSealModule;
}

/**
 * Computes a deterministic cache key for avatar kinds backed by rasterized PNG
 * files (`preset` vector artwork and custom uploaded `image` photos).
 * Returns `null` for `emoji` and `initials` which render natively on iOS and
 * via lightweight fallback badges on Android.
 */
export function buildLiveActivityAvatarCacheKey(config: EntityAvatarConfig): string | null {
  if (config.kind === 'image') {
    const normalized = config.assetId.trim().toLowerCase();
    return SAFE_ASSET_ID_RE.test(normalized) ? `image:${normalized}` : null;
  }
  if (config.kind === 'preset') {
    const id = config.id.trim().toLowerCase();
    const tone = (config.tone || 'coral').trim().toLowerCase();
    if (!id) return null;
    return `preset:${id}:${tone}`;
  }
  return null;
}

/**
 * Computes a flat, strictly sanitized `.png` filename (`<= 48` chars, `[a-z0-9._-]`,
 * zero path separators) for the shared `live-activity-avatars/` container.
 * Changes whenever preset ID, tone, or custom image asset changes so Live Activity
 * payload deduplication automatically pushes the updated avatar.
 */
export function buildLiveActivityAvatarFileName(config: EntityAvatarConfig): string | null {
  if (config.kind === 'image') {
    const normalized = config.assetId.trim().toLowerCase();
    if (!SAFE_ASSET_ID_RE.test(normalized)) return null;
    return `avatar-${normalized.slice(0, 16)}.png`;
  }
  if (config.kind === 'preset') {
    const id = config.id.trim().toLowerCase();
    const tone = resolveCanonicalTone(config.tone);
    if (!id) return null;
    if (SAFE_PRESET_ID_RE.test(id)) {
      const candidate = `p1-${id}-${tone}.png`;
      if (candidate.length <= MAX_FILENAME_LENGTH) {
        return candidate;
      }
    }
    const hashHex = fnv1aHash(`${id}:${tone}`).toString(16).padStart(8, '0');
    return `p1-${hashHex}-${tone}.png`;
  }
  return null;
}

/**
 * Builds a native rasterization descriptor (`vector` layers for built-in presets or
 * `image` for custom photos) matching `TideHandPushSealModule`'s `NotificationAvatarRasterizer`
 * contract so Live Activities and Push Notifications share identical artwork.
 */
export function buildLiveActivityAvatarRasterEntry(params: {
  config: EntityAvatarConfig;
  entityKind: LiveActivityEntityKind;
  entityName: string;
  imageUri?: string;
}): NativeNotificationAvatarEntry | null {
  const { config, entityKind, entityName, imageUri } = params;
  const tone = config.tone || 'coral';
  const palette = AVATAR_TONE_PALETTES.light[tone] ?? AVATAR_TONE_PALETTES.light.coral;
  const fallbackInitial = entityInitial(entityName, entityKind === 'flow' ? 'F' : entityKind === 'group' ? 'G' : 'B');

  if (config.kind === 'preset') {
    try {
      const layers = avatarFrame(config.id, {
        state: 'idle',
        dark: false,
        size: 128,
        still: true,
      });
      if (!layers.length) return null;
      return {
        entityKey: `${entityKind}:preset:${config.id}:${tone}`,
        kind: 'vector',
        presetId: config.id,
        bgHex: palette.bg,
        fgHex: palette.fg,
        initial: fallbackInitial,
        layers,
      };
    } catch {
      return null;
    }
  }

  if (config.kind === 'image' && imageUri && (imageUri.startsWith('file://') || imageUri.startsWith('/'))) {
    return {
      entityKey: `${entityKind}:image:${config.assetId.toLowerCase()}`,
      kind: 'image',
      bgHex: palette.bg,
      fgHex: palette.fg,
      imageUri,
      initial: fallbackInitial,
    };
  }

  return null;
}

/**
 * Rasterizes and writes a Live Activity avatar PNG (`preset` vector artwork or
 * local cached `image`) into the shared `live-activity-avatars/` container via
 * `TideHandPushSeal.cacheLiveActivityAvatar`.
 */
export async function cacheLiveActivityAvatarEntry(
  fileName: string,
  entry: NativeNotificationAvatarEntry,
): Promise<string | null> {
  const mod = getPushSealNativeModule();
  if (!mod?.cacheLiveActivityAvatar) return null;
  try {
    const saved = await mod.cacheLiveActivityAvatar(fileName, entry);
    return typeof saved === 'string' && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}
