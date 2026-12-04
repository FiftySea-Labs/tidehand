/**
 * Authoritative catalog of TideHand Settings pages shared between the main host
 * (AI settings discovery and deep-link tools) and the desktop renderer.
 * Keeping one source of truth prevents AI models from inventing non-existent menus.
 */

import { type SharedStaticKey, translateForShared } from '@tidehand/i18n/shared';

export type DesktopLanguage = 'en' | 'zh-CN';
export type DesktopBehavior = {
  keepRunningInBackground: boolean;
  preventSleepDuringRuns: boolean;
  remoteChatContentEnabled?: boolean;
};
export type DesktopNotificationPreferences = {
  approval: boolean;
  completion: boolean;
  failure: boolean;
  sound?: boolean;
  summarize?: boolean;
};
export type ShortcutOverrides = Record<string, string | null>;

export const DEFAULT_DESKTOP_NOTIFICATIONS: DesktopNotificationPreferences = {
  approval: true,
  completion: false,
  failure: true,
  sound: true,
  summarize: true,
};

export const DEFAULT_DESKTOP_BEHAVIOR: DesktopBehavior = {
  keepRunningInBackground: true,
  preventSleepDuringRuns: true,
  remoteChatContentEnabled: false,
};

export const ALLOWED_SHORTCUT_IDS = new Set([
  'search',
  'openInbox',
  'toggleSidebar',
  'toggleInspector',
  'newItem',
  'findInChat',
  'switchHost',
]);

export type SettingsPlaceId =
  | 'overview'
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'shortcuts'
  | 'models'
  | 'routes'
  | 'runtimes'
  | 'voice'
  | 'usage'
  | 'skills'
  | 'mcp'
  | 'browser'
  | 'channels'
  | 'remote'
  | 'permissions'
  | 'data'
  | 'updates'
  | 'diagnostics';

export type SettingsPlacePolicy = 'direct_undo' | 'confirm' | 'owner_ui_only' | 'secret_handoff';

export interface SettingsPlace {
  id: SettingsPlaceId;
  path: string;
  titleKey: SharedStaticKey;
  summaryKey: SharedStaticKey;
  keywordsKey: SharedStaticKey;
  policy: SettingsPlacePolicy;
  aiSections?: readonly string[];
}

export const SETTINGS_PLACES: readonly SettingsPlace[] = [
  {
    id: 'overview',
    path: 'settings/overview',
    titleKey: 'presets.settingsPlace.overview.title',
    summaryKey: 'presets.settingsPlace.overview.summary',
    keywordsKey: 'presets.settingsPlace.overview.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'general',
    path: 'settings/general',
    titleKey: 'presets.settingsPlace.general.title',
    summaryKey: 'presets.settingsPlace.general.summary',
    keywordsKey: 'presets.settingsPlace.general.keywords',
    policy: 'direct_undo',
    aiSections: ['language', 'desktop_behavior'],
  },
  {
    id: 'appearance',
    path: 'settings/appearance',
    titleKey: 'presets.settingsPlace.appearance.title',
    summaryKey: 'presets.settingsPlace.appearance.summary',
    keywordsKey: 'presets.settingsPlace.appearance.keywords',
    policy: 'direct_undo',
    aiSections: ['appearance'],
  },
  {
    id: 'notifications',
    path: 'settings/notifications',
    titleKey: 'presets.settingsPlace.notifications.title',
    summaryKey: 'presets.settingsPlace.notifications.summary',
    keywordsKey: 'presets.settingsPlace.notifications.keywords',
    policy: 'direct_undo',
    aiSections: ['notifications'],
  },
  {
    id: 'shortcuts',
    path: 'settings/shortcuts',
    titleKey: 'presets.settingsPlace.shortcuts.title',
    summaryKey: 'presets.settingsPlace.shortcuts.summary',
    keywordsKey: 'presets.settingsPlace.shortcuts.keywords',
    policy: 'direct_undo',
    aiSections: ['shortcuts'],
  },
  {
    id: 'models',
    path: 'settings/models',
    titleKey: 'presets.settingsPlace.models.title',
    summaryKey: 'presets.settingsPlace.models.summary',
    keywordsKey: 'presets.settingsPlace.models.keywords',
    policy: 'secret_handoff',
    aiSections: ['models', 'bot_model'],
  },
  {
    id: 'routes',
    path: 'settings/models/routes',
    titleKey: 'presets.settingsPlace.routes.title',
    summaryKey: 'presets.settingsPlace.routes.summary',
    keywordsKey: 'presets.settingsPlace.routes.keywords',
    policy: 'owner_ui_only',
    aiSections: ['models'],
  },
  {
    id: 'runtimes',
    path: 'settings/models/runtimes',
    titleKey: 'presets.settingsPlace.runtimes.title',
    summaryKey: 'presets.settingsPlace.runtimes.summary',
    keywordsKey: 'presets.settingsPlace.runtimes.keywords',
    policy: 'owner_ui_only',
    aiSections: ['models'],
  },
  {
    id: 'voice',
    path: 'settings/voice',
    titleKey: 'presets.settingsPlace.voice.title',
    summaryKey: 'presets.settingsPlace.voice.summary',
    keywordsKey: 'presets.settingsPlace.voice.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'skills',
    path: 'settings/skills',
    titleKey: 'presets.settingsPlace.skills.title',
    summaryKey: 'presets.settingsPlace.skills.summary',
    keywordsKey: 'presets.settingsPlace.skills.keywords',
    policy: 'confirm',
    aiSections: ['skills'],
  },
  {
    id: 'mcp',
    path: 'settings/mcp',
    titleKey: 'presets.settingsPlace.mcp.title',
    summaryKey: 'presets.settingsPlace.mcp.summary',
    keywordsKey: 'presets.settingsPlace.mcp.keywords',
    policy: 'confirm',
    aiSections: ['mcp'],
  },
  {
    id: 'browser',
    path: 'settings/mcp/local',
    titleKey: 'presets.settingsPlace.browser.title',
    summaryKey: 'presets.settingsPlace.browser.summary',
    keywordsKey: 'presets.settingsPlace.browser.keywords',
    policy: 'owner_ui_only',
    aiSections: ['browser'],
  },
  {
    id: 'usage',
    path: 'settings/usage',
    titleKey: 'presets.settingsPlace.usage.title',
    summaryKey: 'presets.settingsPlace.usage.summary',
    keywordsKey: 'presets.settingsPlace.usage.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'channels',
    path: 'settings/channels',
    titleKey: 'presets.settingsPlace.channels.title',
    summaryKey: 'presets.settingsPlace.channels.summary',
    keywordsKey: 'presets.settingsPlace.channels.keywords',
    policy: 'secret_handoff',
  },
  {
    id: 'remote',
    path: 'settings/remote',
    titleKey: 'presets.settingsPlace.remote.title',
    summaryKey: 'presets.settingsPlace.remote.summary',
    keywordsKey: 'presets.settingsPlace.remote.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'permissions',
    path: 'settings/permissions',
    titleKey: 'presets.settingsPlace.permissions.title',
    summaryKey: 'presets.settingsPlace.permissions.summary',
    keywordsKey: 'presets.settingsPlace.permissions.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'data',
    path: 'settings/data',
    titleKey: 'presets.settingsPlace.data.title',
    summaryKey: 'presets.settingsPlace.data.summary',
    keywordsKey: 'presets.settingsPlace.data.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'updates',
    path: 'settings/updates',
    titleKey: 'presets.settingsPlace.updates.title',
    summaryKey: 'presets.settingsPlace.updates.summary',
    keywordsKey: 'presets.settingsPlace.updates.keywords',
    policy: 'owner_ui_only',
  },
  {
    id: 'diagnostics',
    path: 'settings/diagnostics',
    titleKey: 'presets.settingsPlace.diagnostics.title',
    summaryKey: 'presets.settingsPlace.diagnostics.summary',
    keywordsKey: 'presets.settingsPlace.diagnostics.keywords',
    policy: 'owner_ui_only',
  },
];

export const SETTINGS_PLACE_IDS: readonly SettingsPlaceId[] = SETTINGS_PLACES.map((place) => place.id);

const placeById = new Map<string, SettingsPlace>(SETTINGS_PLACES.map((place) => [place.id, place]));
const validPaths = new Set<string>(SETTINGS_PLACES.map((place) => place.path));

export function isSettingsPlaceId(value: unknown): value is SettingsPlaceId {
  return typeof value === 'string' && placeById.has(value);
}

export function findSettingsPlace(id: SettingsPlaceId): SettingsPlace {
  const found = placeById.get(id);
  if (!found) {
    throw new Error(`Unknown settings place: ${id}`);
  }
  return found;
}

const SAFE_SETTINGS_QUERY_PARAM_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const ALLOWED_SETTINGS_QUERY_KEYS = new Set(['target', 'expand', 'focus', 'action']);

export function splitSettingsRoutePath(rawPath: string): { basePath: string; query: URLSearchParams | null } {
  const qIndex = rawPath.indexOf('?');
  if (qIndex < 0) return { basePath: rawPath, query: null };
  return {
    basePath: rawPath.slice(0, qIndex),
    query: new URLSearchParams(rawPath.slice(qIndex + 1)),
  };
}

export function isValidSettingsRoutePath(path: string): boolean {
  const { basePath, query } = splitSettingsRoutePath(path);
  if (!validPaths.has(basePath)) return false;
  if (!query) return true;
  for (const [key, value] of query.entries()) {
    if (!ALLOWED_SETTINGS_QUERY_KEYS.has(key)) return false;
    if (!SAFE_SETTINGS_QUERY_PARAM_RE.test(value)) return false;
  }
  return true;
}

export function resolveSettingsPlaceText(place: SettingsPlace, locale: DesktopLanguage) {
  const t = translateForShared(locale);
  return {
    title: t(place.titleKey),
    summary: t(place.summaryKey),
  };
}

function keywordsForPlace(place: SettingsPlace): string[] {
  const enKw = translateForShared('en')(place.keywordsKey);
  const zhKw = translateForShared('zh-CN')(place.keywordsKey);
  return `${enKw},${zhKw}`
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Scores and ranks Settings places by keyword, title, and summary matches across supported locales.
 */
export function searchSettingsPlaces(query?: string, limit = 6): SettingsPlace[] {
  const normalized = query?.trim().toLowerCase() ?? '';
  if (!normalized) {
    return SETTINGS_PLACES.slice(0, limit);
  }
  const tokens = normalized.split(/[\s,，、/]+/).filter(Boolean);
  const tEn = translateForShared('en');
  const tZh = translateForShared('zh-CN');
  const scored = SETTINGS_PLACES.map((place) => {
    let score = 0;
    const idLower = place.id.toLowerCase();
    const keywords = keywordsForPlace(place);
    const titleLower = `${tEn(place.titleKey)} ${tZh(place.titleKey)}`.toLowerCase();
    const summaryLower = `${tEn(place.summaryKey)} ${tZh(place.summaryKey)}`.toLowerCase();
    if (idLower === normalized || keywords.some((k) => k === normalized)) score += 10;
    if (titleLower.includes(normalized)) score += 6;
    for (const token of tokens) {
      if (idLower.includes(token)) score += 4;
      if (keywords.some((k) => k.includes(token) || token.includes(k))) score += 3;
      if (titleLower.includes(token)) score += 3;
      if (summaryLower.includes(token)) score += 1;
    }
    return { place, score };
  }).filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.place);
}
