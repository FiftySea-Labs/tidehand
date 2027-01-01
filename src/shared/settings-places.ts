/**
 * Authoritative catalog of TideHand Settings pages shared between the main host
 * (AI settings discovery and deep-link tools) and the desktop renderer.
 * Keeping one source of truth prevents AI models from inventing non-existent menus.
 */

import { type SharedStaticKey, translateForShared } from '@tidehand/i18n/shared';

export type DesktopLanguage = 'en' | 'zh-CN';
export const SLEEP_PREVENTION_MODES = ['off', 'during_runs', 'always'] as const;
export type SleepPreventionMode = (typeof SLEEP_PREVENTION_MODES)[number];

export type DesktopBehavior = {
  keepRunningInBackground: boolean;
  /** Legacy boolean kept in sync with `sleepPreventionMode` (`sleepPreventionMode !== 'off'`). */
  preventSleepDuringRuns: boolean;
  /** Controls idle system sleep prevention: off, only while runs execute, or always while TideHand runs. */
  sleepPreventionMode?: SleepPreventionMode;
  remoteChatContentEnabled?: boolean;
  sshEnabled?: boolean;
  /** Opt-in (default OFF) lightweight auxiliary-model auto-review for routine workspace_auto approvals. */
  aiAutoReviewEnabled?: boolean;
  statusIslandEnabled?: boolean;
  statusIslandQuietOnFocusedRoute?: boolean;
  /** Opt-in (default OFF) silent background pre-compaction when idle >= 20s at >= 65% context. */
  backgroundPreCompaction?: boolean;
  /** Default ON soft-cap (50 active/BOT) and 14-day idle session auto-archive. */
  idleSessionAutoArchive?: boolean;
};

export function isSleepPreventionMode(value: unknown): value is SleepPreventionMode {
  return value === 'off' || value === 'during_runs' || value === 'always';
}

/**
 * Resolves the effective sleep prevention mode, migrating legacy persisted records
 * that only stored `preventSleepDuringRuns`.
 */
export function resolveSleepPreventionMode(
  behavior?: Pick<Partial<DesktopBehavior>, 'sleepPreventionMode' | 'preventSleepDuringRuns'>,
): SleepPreventionMode {
  if (isSleepPreventionMode(behavior?.sleepPreventionMode)) {
    return behavior.sleepPreventionMode;
  }
  if (typeof behavior?.preventSleepDuringRuns === 'boolean') {
    return behavior.preventSleepDuringRuns ? 'during_runs' : 'off';
  }
  return 'during_runs';
}

/**
 * Checks whether a patch simultaneously specifies contradictory `sleepPreventionMode`
 * and legacy `preventSleepDuringRuns` values.
 */
export function hasContradictorySleepPreventionPatch(
  patch: Pick<Partial<DesktopBehavior>, 'sleepPreventionMode' | 'preventSleepDuringRuns'>,
): boolean {
  if (!isSleepPreventionMode(patch.sleepPreventionMode) || typeof patch.preventSleepDuringRuns !== 'boolean') {
    return false;
  }
  return (patch.sleepPreventionMode !== 'off') !== patch.preventSleepDuringRuns;
}

/**
 * Merges a sleep-prevention patch while keeping `sleepPreventionMode` and legacy
 * `preventSleepDuringRuns` synchronized without allowing legacy `true` echoes to
 * downgrade an active `'always'` preference.
 */
export function applySleepPreventionPatch(
  current: Pick<Partial<DesktopBehavior>, 'sleepPreventionMode' | 'preventSleepDuringRuns'>,
  patch: Pick<Partial<DesktopBehavior>, 'sleepPreventionMode' | 'preventSleepDuringRuns'>,
): { sleepPreventionMode: SleepPreventionMode; preventSleepDuringRuns: boolean } {
  const currentMode = resolveSleepPreventionMode(current);
  let nextMode: SleepPreventionMode;
  if (isSleepPreventionMode(patch.sleepPreventionMode)) {
    nextMode = patch.sleepPreventionMode;
  } else if (typeof patch.preventSleepDuringRuns === 'boolean') {
    if (!patch.preventSleepDuringRuns) {
      nextMode = 'off';
    } else {
      nextMode = currentMode === 'always' ? 'always' : 'during_runs';
    }
  } else {
    nextMode = currentMode;
  }
  return {
    sleepPreventionMode: nextMode,
    preventSleepDuringRuns: nextMode !== 'off',
  };
}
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
  sleepPreventionMode: 'during_runs',
  remoteChatContentEnabled: false,
  sshEnabled: true,
  aiAutoReviewEnabled: false,
  statusIslandEnabled: true,
  statusIslandQuietOnFocusedRoute: true,
  backgroundPreCompaction: false,
  idleSessionAutoArchive: true,
};

export const ALLOWED_SHORTCUT_IDS = new Set([
  'search',
  'openInbox',
  'openSettings',
  'toggleSidebar',
  'toggleInspector',
  'newItem',
  'newConversation',
  'findInChat',
  'switchHost',
  'toggleTerminal',
  'summonQuickDock',
  'toggleStatusIsland',
  'screenAsk',
  'projectQuickOpen',
  'projectSearchBody',
  'projectMarkdown',
  'projectDuplicate',
  'projectClipboard',
  'projectChoose',
  'projectPrevious',
  'projectReopen',
  'projectWorksets',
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
    aiSections: ['language', 'user_profile', 'desktop_behavior'],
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
    aiSections: ['models'],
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
const validPaths = new Set<string>([
  ...SETTINGS_PLACES.map((place) => place.path),
  'settings/permissions/system',
  'settings/permissions/grants',
]);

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
const SAFE_SETTINGS_ANCHOR_RE = /^[A-Za-z0-9._-]{1,96}$/;
const ALLOWED_SETTINGS_QUERY_KEYS = new Set(['target', 'expand', 'focus', 'action']);

/**
 * Authoritative per-page DOM anchor IDs (`data-setting-target`) shared between
 * the main-process AI capability/settings tools (`app_capabilities` / `open_settings_link`)
 * and the desktop Settings search registry.
 */
export const SETTINGS_PLACE_ANCHORS: Readonly<Record<SettingsPlaceId, readonly string[]>> = {
  overview: ['overview.root'],
  general: [
    'general.language',
    'general.displayName',
    'general.userProfile',
    'general.appLock',
    'general.keepRunningInBackground',
    'general.preventSleepDuringRuns',
    'general.launchAtLogin',
    'general.remoteChatContent',
    'general.statusIsland',
    'general.statusIslandQuiet',
    'general.backgroundPreCompaction',
    'general.idleSessionAutoArchive',
  ],
  appearance: [
    'appearance.mode',
    'appearance.colorTheme',
    'appearance.accentColor',
    'appearance.appIcon',
    'appearance.fontSize',
    'appearance.density',
    'appearance.interfaceFont',
    'appearance.codeFont',
    'appearance.highContrast',
    'appearance.reduceMotion',
    'appearance.customThemes',
  ],
  notifications: [
    'notifications.approval',
    'notifications.completion',
    'notifications.failure',
    'notifications.sound',
    'notifications.summarize',
  ],
  shortcuts: [
    'shortcuts.list',
    'shortcuts.item.search',
    'shortcuts.item.toggleSidebar',
    'shortcuts.item.toggleInspector',
    'shortcuts.item.newItem',
    'shortcuts.item.findInChat',
    'shortcuts.item.switchHost',
    'shortcuts.item.toggleTerminal',
    'shortcuts.item.summonQuickDock',
    'shortcuts.item.toggleStatusIsland',
    'shortcuts.item.screenAsk',
  ],
  models: ['models.providers', 'models.defaultModel', 'models.semanticSearch'],
  routes: ['routes.defaultModels', 'routes.subagentAuxiliary'],
  runtimes: ['runtimes.list', 'runtimes.autoCheck', 'runtimes.autoUpdate'],
  voice: ['voice.root', 'voice.hotwords', 'voice.microphone'],
  usage: ['usage.summary', 'usage.budget'],
  skills: ['skills.root', 'skills.system'],
  mcp: ['mcp.root', 'mcp.projectExtensions'],
  browser: ['local.browser', 'local.webSearch', 'local.computerUse'],
  channels: ['channels.list', 'channels.webhooks'],
  remote: ['remote.access', 'remote.pairing', 'remote.outboundMcp', 'remote.audit'],
  permissions: [
    'permissions.systemPermissions',
    'permissions.sshTools',
    'permissions.aiAutoReview',
    'notifications.quietHours',
    'permissions.authorizedFolders',
    'permissions.savedApprovalRules',
    'permissions.encryptedVault',
    'permissions.trustedLan',
  ],
  data: [
    'data.storageOverview',
    'data.location',
    'data.botWorkspaces',
    'data.backupLocation',
    'data.workspaceBackups',
    'data.workspaceMigration',
    'data.portableZip',
  ],
  updates: [
    'updates.status',
    'updates.channel',
    'updates.autoCheck',
    'updates.autoDownload',
    'updates.installOnQuit',
    'updates.autoInstall',
  ],
  diagnostics: [
    'diagnostics.health',
    'diagnostics.logLevel',
    'diagnostics.developerMode',
    'diagnostics.export',
    'diagnostics.telemetry',
  ],
};

export function getAnchorsForSettingsPlace(placeId: SettingsPlaceId): readonly string[] {
  return SETTINGS_PLACE_ANCHORS[placeId] ?? [];
}

export function isKnownSettingsAnchorForPlace(placeId: SettingsPlaceId, anchorId: string): boolean {
  return getAnchorsForSettingsPlace(placeId).includes(anchorId);
}

/**
 * Builds a validated desktop Settings route path with optional query parameters
 * for precision anchor scrolling, entity focusing, and modal actions.
 * Unknown or cross-page targets are dropped safely so navigation still opens the page.
 */
export function buildSettingsRoutePath(
  placeId: SettingsPlaceId,
  options?: {
    target?: string;
    expand?: string;
    focus?: string;
    action?: 'add' | 'focus_credential';
  },
): { path: string; targetAccepted: boolean } {
  const place = findSettingsPlace(placeId);
  const query = new URLSearchParams();
  let targetAccepted = false;

  if (options?.target) {
    const candidate = options.target.trim();
    if (SAFE_SETTINGS_ANCHOR_RE.test(candidate) && isKnownSettingsAnchorForPlace(placeId, candidate)) {
      query.set('target', candidate);
      targetAccepted = true;
    }
  }
  if (options?.expand) {
    const candidate = options.expand.trim();
    if (SAFE_SETTINGS_ANCHOR_RE.test(candidate)) {
      query.set('expand', candidate);
    }
  }
  if (options?.focus) {
    const candidate = options.focus.trim();
    if (SAFE_SETTINGS_QUERY_PARAM_RE.test(candidate)) {
      query.set('focus', candidate);
    }
  }
  if (options?.action === 'add' || options?.action === 'focus_credential') {
    query.set('action', options.action);
  }

  const qs = query.toString();
  return {
    path: qs ? `${place.path}?${qs}` : place.path,
    targetAccepted,
  };
}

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

export const EXECUTOR_INSPECTOR_SECTIONS = ['permissions', 'shell', 'workspace', 'capabilities', 'automation'] as const;

export type ExecutorInspectorSection = (typeof EXECUTOR_INSPECTOR_SECTIONS)[number];

const EXECUTOR_INSPECTOR_SECTION_SET: ReadonlySet<string> = new Set(EXECUTOR_INSPECTOR_SECTIONS);
const SAFE_EXECUTOR_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isExecutorInspectorSection(value: unknown): value is ExecutorInspectorSection {
  return typeof value === 'string' && EXECUTOR_INSPECTOR_SECTION_SET.has(value);
}

/**
 * Builds a validated route pointing directly to a section inside a BOT or Flow inspector.
 */
export function buildExecutorInspectorRoutePath(
  executor: { kind: 'bot' | 'flow'; id: string },
  section: ExecutorInspectorSection,
): string {
  const cleanId = executor.id.trim();
  if (!SAFE_EXECUTOR_ID_RE.test(cleanId) || cleanId === '.' || cleanId === '..') {
    throw new Error(`Invalid executor id for inspector route: ${executor.id}`);
  }
  const prefix = executor.kind === 'bot' ? 'bots' : 'flows';
  return `${prefix}/${cleanId}?inspector=${section}`;
}

/**
 * Parses a validated `bots/<id>?inspector=<section>` or `flows/<id>?inspector=<section>` route.
 */
export function parseExecutorInspectorRoutePath(
  rawPath: string,
): { kind: 'bot' | 'flow'; id: string; section: ExecutorInspectorSection } | undefined {
  const { basePath, query } = splitSettingsRoutePath(rawPath.trim());
  if (!query) return undefined;
  const entries = [...query.entries()];
  if (entries.length !== 1 || entries[0]?.[0] !== 'inspector') return undefined;
  const section = entries[0]?.[1];
  if (!isExecutorInspectorSection(section)) return undefined;
  const parts = basePath.split('/');
  if (parts.length !== 2) return undefined;
  const [prefix, id] = parts;
  if ((prefix !== 'bots' && prefix !== 'flows') || !id || !SAFE_EXECUTOR_ID_RE.test(id) || id === '.' || id === '..') {
    return undefined;
  }
  return { kind: prefix === 'bots' ? 'bot' : 'flow', id, section };
}

export function isValidExecutorInspectorRoutePath(rawPath: string): boolean {
  return Boolean(parseExecutorInspectorRoutePath(rawPath));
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
