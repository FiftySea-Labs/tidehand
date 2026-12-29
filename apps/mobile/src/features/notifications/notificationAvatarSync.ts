import {
  AVATAR_TONE_PALETTES,
  avatarFrame,
  entityInitial,
  resolveBotAvatar,
  resolveFlowAvatar,
  type AvatarLayer,
} from '@tidehand/avatar-kit';
import { tMobile, type MobileLanguage } from '../../i18n';

export interface NativeNotificationPreferences {
  language: MobileLanguage;
  fallbackTitle: string;
  fallbackBody: string;
  allowOnceLabel: string;
  declineLabel: string;
  attentionChannelName: string;
  runsChannelName: string;
  pairedHostCount: number;
}

export interface NativeNotificationAvatarEntry {
  entityKey: string;
  kind: 'vector' | 'emoji' | 'initials' | 'image';
  presetId?: string;
  bgHex: string;
  fgHex: string;
  emoji?: string;
  initial?: string;
  imageUri?: string;
  layers?: readonly AvatarLayer[];
}

export interface NotificationAvatarSyncAdapter {
  syncNotificationPreferences?(prefs: NativeNotificationPreferences): Promise<void>;
  syncNotificationAvatars?(hostId: string, entries: NativeNotificationAvatarEntry[]): Promise<void>;
}

export interface NotificationAvatarEntityLike {
  id: string;
  name?: string;
  avatar?: unknown;
  avatarColor?: string;
}

export interface NotificationAvatarGroupLike {
  id: string;
  name?: string;
}

/**
 * Builds localized fallback copy, Android channel labels, and paired-host count
 * persisted into App Group / SharedPreferences so background notification
 * extensions never need hardcoded English strings or JS wakeups.
 */
export function buildNativeNotificationPreferences(
  language: MobileLanguage,
  pairedHostCount: number,
): NativeNotificationPreferences {
  return {
    language,
    fallbackTitle: tMobile(language, 'common.appName'),
    fallbackBody: tMobile(language, 'mobile.base.pushFallbackBody'),
    allowOnceLabel: tMobile(language, 'mobile.inbox.allowOnce'),
    declineLabel: tMobile(language, 'mobile.inbox.decline'),
    attentionChannelName: tMobile(language, 'mobile.base.pushChannelAttention'),
    runsChannelName: tMobile(language, 'mobile.base.pushChannelRuns'),
    pairedHostCount: Math.max(0, Math.floor(pairedHostCount)),
  };
}

let registeredAvatarImageResolver: ((assetId: string) => Promise<string | undefined>) | null = null;
const avatarCacheUpdateListeners = new Set<() => void>();

/** Registers the mobile disk avatar cache resolver without coupling pure notification modules to Expo native APIs. */
export function setNotificationAvatarImageResolver(
  resolver: ((assetId: string) => Promise<string | undefined>) | null,
): void {
  registeredAvatarImageResolver = resolver;
}

/** Notifies listeners whenever a new custom avatar image finishes caching to disk. */
export function notifyNotificationAvatarImageCached(): void {
  for (const listener of avatarCacheUpdateListeners) {
    listener();
  }
}

export function subscribeNotificationAvatarImageCached(listener: () => void): () => void {
  avatarCacheUpdateListeners.add(listener);
  return () => {
    avatarCacheUpdateListeners.delete(listener);
  };
}

/**
 * Builds deterministic native rasterization descriptors for all BOTs, Flows,
 * and Group Chats belonging to a paired host.
 */
export async function buildNotificationAvatarEntries(params: {
  bots: readonly NotificationAvatarEntityLike[];
  flows: readonly NotificationAvatarEntityLike[];
  groupChats?: readonly NotificationAvatarGroupLike[];
  resolveImageUri?: (assetId: string) => Promise<string | undefined>;
}): Promise<NativeNotificationAvatarEntry[]> {
  const resolveImage = params.resolveImageUri ?? registeredAvatarImageResolver ?? undefined;
  const entries: NativeNotificationAvatarEntry[] = [];

  const appendEntity = async (entityKind: 'bot' | 'flow', item: NotificationAvatarEntityLike) => {
    const id = item.id?.trim();
    if (!id) return;
    const avatar = entityKind === 'bot' ? resolveBotAvatar(item) : resolveFlowAvatar(item);
    const palette = AVATAR_TONE_PALETTES.light[avatar.tone] ?? AVATAR_TONE_PALETTES.light.coral;
    const initial = entityInitial(item.name, entityKind === 'bot' ? 'B' : 'F');
    const entityKey = `${entityKind}:${id}`;

    if (avatar.kind === 'preset') {
      try {
        const layers = avatarFrame(avatar.id, {
          state: 'idle',
          dark: false,
          size: 128,
          still: true,
        });
        entries.push({
          entityKey,
          kind: 'vector',
          presetId: avatar.id,
          bgHex: palette.bg,
          fgHex: palette.fg,
          initial,
          layers,
        });
        return;
      } catch {
        // Unknown preset falls through to crisp initial badge.
      }
    }

    if (avatar.kind === 'emoji') {
      entries.push({
        entityKey,
        kind: 'emoji',
        bgHex: palette.bg,
        fgHex: palette.fg,
        emoji: avatar.emoji,
        initial,
      });
      return;
    }

    if (avatar.kind === 'image' && resolveImage) {
      const uri = await resolveImage(avatar.assetId).catch(() => undefined);
      if (uri && (uri.startsWith('file://') || uri.startsWith('/'))) {
        entries.push({
          entityKey,
          kind: 'image',
          bgHex: palette.bg,
          fgHex: palette.fg,
          imageUri: uri,
          initial,
        });
        return;
      }
    }

    entries.push({
      entityKey,
      kind: 'initials',
      bgHex: palette.bg,
      fgHex: palette.fg,
      initial,
    });
  };

  for (const bot of params.bots) {
    await appendEntity('bot', bot);
  }
  for (const flow of params.flows) {
    await appendEntity('flow', flow);
  }
  for (const group of params.groupChats ?? []) {
    const id = group.id?.trim();
    if (!id) continue;
    const palette = AVATAR_TONE_PALETTES.light.cobalt;
    entries.push({
      entityKey: `group:${id}`,
      kind: 'initials',
      bgHex: palette.bg,
      fgHex: palette.fg,
      initial: entityInitial(group.name, 'G'),
    });
  }

  return entries;
}

const lastSyncedDigestByHost = new Map<string, string>();

function computeEntriesDigest(entries: readonly NativeNotificationAvatarEntry[]): string {
  return entries
    .map((e) => {
      const layerSig = e.layers?.length
        ? `${e.layers.length}:${e.layers[0]?.d.slice(0, 24) ?? ''}:${e.layers[e.layers.length - 1]?.d.slice(0, 24) ?? ''}`
        : '0';
      return `${e.entityKey}|${e.kind}|${e.presetId ?? ''}|${e.bgHex}|${e.emoji ?? ''}|${e.initial ?? ''}|${e.imageUri ?? ''}|${layerSig}`;
    })
    .join(';');
}

/**
 * Syncs pre-rendered entity avatar PNGs into the native shared notification
 * container (iOS App Group / Android filesDir), skipping redundant writes when
 * nothing changed for that host.
 */
export async function syncHostNotificationAvatars(params: {
  hostId: string;
  bots: readonly NotificationAvatarEntityLike[];
  flows: readonly NotificationAvatarEntityLike[];
  groupChats?: readonly NotificationAvatarGroupLike[];
  nativeSealSync?: NotificationAvatarSyncAdapter;
  resolveImageUri?: (assetId: string) => Promise<string | undefined>;
}): Promise<boolean> {
  if (!params.hostId.trim() || !params.nativeSealSync?.syncNotificationAvatars) return false;
  const entries = await buildNotificationAvatarEntries({
    bots: params.bots,
    flows: params.flows,
    groupChats: params.groupChats,
    resolveImageUri: params.resolveImageUri,
  });
  const digest = computeEntriesDigest(entries);
  if (lastSyncedDigestByHost.get(params.hostId) === digest) return false;
  await params.nativeSealSync.syncNotificationAvatars(params.hostId, entries);
  lastSyncedDigestByHost.set(params.hostId, digest);
  return true;
}

export function clearNotificationAvatarSyncDigest(hostId?: string): void {
  if (hostId) {
    lastSyncedDigestByHost.delete(hostId);
  } else {
    lastSyncedDigestByHost.clear();
  }
}
