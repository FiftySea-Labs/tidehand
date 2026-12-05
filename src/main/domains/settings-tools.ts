/**
 * Built-in product settings control-plane tools (`domain: 'settings'`, deferred exposure).
 *
 * Design principles:
 * - Single source of truth: delegates every mutation to the exact same host services
 *   used by the Settings UI (`appearance`, `desktop/settings`, `bots`), never raw file edits.
 * - Defense-in-depth: enforces owner-only provenance (`assertOwnerSettingsWrite`),
 *   unreviewed non-owner memory taint blocking, secret-field rejection, one-way permission
 *   tightening, per-run write budget (`SETTINGS_WRITE_BUDGET = 10`), and persistent SQLite Undo.
 * - Zero Eager token bloat: all 4 tools use `exposure: 'deferred'` via `tool_search`/`tool_call`.
 */

import { z } from 'zod';
import {
  ACCENT_PRESET_IDS,
  APP_ICON_IDS,
  APPEARANCE_MODES,
  BUILTIN_THEME_PRESET_IDS,
  CHAT_WIDTH_PRESETS,
  CONTRAST_MODES,
  DEFAULT_APPEARANCE_PREFERENCE,
  DENSITY_PRESETS,
  FONT_SIZE_PRESETS,
  MOTION_MODES,
  type AppearancePreference,
  type AppearanceSnapshot,
} from '../../shared/appearance';
import type { BrowserSettingsState } from '../../shared/browser';
import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Execution,
  type ExecutorPermissionPolicy,
  type Item,
  type ModelSelection,
  type Run,
  type Store,
} from '../../shared/host';
import {
  ALLOWED_SHORTCUT_IDS,
  buildExecutorInspectorRoutePath,
  buildSettingsRoutePath,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  EXECUTOR_INSPECTOR_SECTIONS,
  findSettingsPlace,
  getAnchorsForSettingsPlace,
  isExecutorInspectorSection,
  isSettingsPlaceId,
  isValidExecutorInspectorRoutePath,
  isValidSettingsRoutePath,
  resolveSettingsPlaceText,
  searchSettingsPlaces,
  SETTINGS_PLACE_IDS,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ExecutorInspectorSection,
  type SettingsPlaceId,
  type ShortcutOverrides,
} from '../../shared/settings-places';
import { searchControlCatalog } from '../capabilities/control-search';
import {
  findProductCapability,
  findProductHelp,
  PRODUCT_CAPABILITIES,
  PRODUCT_HELP_DOCS,
  searchProductHelp,
} from '../capabilities/product-catalog';
import { toSuggestedCapabilityLink, type CapabilitySnapshot } from '../capabilities/registry';
import type { Bots } from './bots';
import {
  buildMcpDiscovery,
  buildSkillsDiscovery,
  executeMcpSettingsUpdate,
  executeSkillSettingsUpdate,
  type CapabilityControlDeps,
} from './capability-settings-tools';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

export const SETTINGS_WRITE_BUDGET = 10;

export type SettingsEffectiveTiming = 'immediate' | 'next_turn' | 'when_idle' | 'restart_required';

export type DiscoverSection =
  | 'appearance'
  | 'language'
  | 'notifications'
  | 'shortcuts'
  | 'desktop_behavior'
  | 'bot'
  | 'user_profile'
  | 'diagnostics'
  | 'usage'
  | 'quota'
  | 'models'
  | 'mcp'
  | 'skills'
  | 'browser'
  | 'computer_use'
  | 'places';

export type WritableSettingsSection =
  | 'appearance'
  | 'language'
  | 'notifications'
  | 'shortcuts'
  | 'desktop_behavior'
  | 'bot'
  | 'bot_model'
  | 'user_profile'
  | 'mcp'
  | 'skills';

export type ResettableSettingsSection = 'appearance' | 'notifications' | 'shortcuts';

export interface DesktopSettingsSnapshotForTools {
  version: number;
  language?: DesktopLanguage;
  effectiveLanguage: DesktopLanguage;
  notifications: DesktopNotificationPreferences;
  behavior: DesktopBehavior;
  shortcuts: ShortcutOverrides;
}

export interface RedactedModelSummary {
  connections: Array<{
    id: string;
    name: string;
    provider: string;
    harness?: string;
    enabled: boolean;
    models: Array<{ id: string; name?: string }>;
  }>;
  routes: Array<{
    id: string;
    name: string;
    kind: string;
  }>;
  defaultSelection?: ModelSelection;
}

export interface SettingsBridge {
  getAppearance?(): AppearanceSnapshot;
  updateAppearance?(patch: Data): AppearanceSnapshot;
  resetAppearance?(): AppearanceSnapshot;
  getDesktopSettings?(): DesktopSettingsSnapshotForTools;
  setLanguage?(language: DesktopLanguage, expectedVersion?: number): DesktopSettingsSnapshotForTools;
  updateNotifications?(
    patch: Partial<DesktopNotificationPreferences>,
    expectedVersion?: number,
  ): DesktopSettingsSnapshotForTools;
  updateShortcuts?(
    shortcuts: Record<string, unknown>,
    merge?: boolean,
    expectedVersion?: number,
  ): DesktopSettingsSnapshotForTools;
  updateBehavior?(patch: Partial<DesktopBehavior>, expectedVersion?: number): DesktopSettingsSnapshotForTools;
  resetDesktopSection?(
    section: 'notifications' | 'shortcuts',
    expectedVersion?: number,
  ): DesktopSettingsSnapshotForTools;
  listModelsRedacted?(): RedactedModelSummary;
  getBrowserSettings?(): BrowserSettingsState;
  getComputerUseSettings?(): Data;
}

type StoredBot = Item & {
  version: number;
  name: string;
  role: string;
  summary?: string;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowShell?: boolean;
  autoCompactThreshold?: number;
  selection?: ModelSelection;
  archived?: boolean;
  settingsWriteTaintedBy?: string;
};

type MemoryCandidateRecord = Item & {
  botId: string;
  status: string;
  nonOwnerOrigin?: boolean;
};

const SECRET_KEY_PATTERN = /token|password|secret|api.?key|authorization|credential|cookie|private.?key/i;

const POLICY_RANK: Record<ExecutorPermissionPolicy, number> = {
  ask: 0,
  workspace_auto: 1,
  trusted: 2,
};

const TIER0_OWNER_UI_SECTIONS: Record<string, SettingsPlaceId> = {
  remote: 'remote',
  pairing: 'remote',
  acl: 'remote',
  relay: 'remote',
  channels: 'channels',
  permissions: 'permissions',
  folders: 'permissions',
  browser: 'browser',
  computer_use: 'browser',
  android: 'browser',
  voice: 'voice',
  dictation: 'voice',
  usage: 'usage',
  diagnostics: 'diagnostics',
  updates: 'diagnostics',
  models: 'models',
  providers: 'models',
  routes: 'routes',
  vault: 'permissions',
  keys: 'models',
};

const TIER0_OWNER_UI_TARGETS: Record<string, string> = {
  computer_use: 'local.computerUse',
};

const appCapabilitiesSchema = z.strictObject({
  scope: z
    .enum(['runtime', 'control', 'product', 'help'])
    .optional()
    .describe(
      'Inspection scope: "runtime" (live capability states, prerequisites, and fix links for this run), "control" (settings schema, current values, and writable vs owner-UI-only catalog), "product" (authoritative TideHand feature overview), or "help" (step-by-step UI guides). Defaults to "runtime", or "control" when section is specified.',
    ),
  query: z
    .string()
    .trim()
    .max(160)
    .optional()
    .describe(
      'Optional natural-language keyword (English or Chinese) to search capabilities, settings, features, or help guides.',
    ),
  section: z
    .enum([
      'appearance',
      'language',
      'notifications',
      'shortcuts',
      'desktop_behavior',
      'bot',
      'user_profile',
      'diagnostics',
      'usage',
      'quota',
      'models',
      'mcp',
      'skills',
      'browser',
      'computer_use',
      'places',
    ])
    .optional()
    .describe(
      'Optional specific section (used with scope="control") to inspect current values, defaults, and allowed fields.',
    ),
  capabilityId: z
    .string()
    .trim()
    .max(80)
    .optional()
    .describe(
      'Optional capability ID (for scope="runtime"), feature ID (for scope="product"), or help topic ID (for scope="help").',
    ),
  onlyUnavailable: z
    .boolean()
    .optional()
    .describe(
      'When true with scope="runtime", returns only capabilities that are disabled, blocked, or missing prerequisites.',
    ),
});

const updateSchema = z.strictObject({
  section: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe(
      'Settings section to update: appearance, language, notifications, shortcuts, desktop_behavior, bot, bot_model, user_profile, mcp, or skills.',
    ),
  patch: z
    .record(z.string(), z.unknown())
    .describe('Fields to update within the chosen section. Never include API keys, tokens, or secrets.'),
});

const resetSchema = z.strictObject({
  section: z
    .enum(['appearance', 'notifications', 'shortcuts'])
    .describe(
      'Settings section to reset to factory defaults (appearance, notifications, or shortcuts). Never deletes user data or memories.',
    ),
});

const openSettingsLinkSchema = z.strictObject({
  scope: z
    .enum(['settings', 'executor_inspector'])
    .optional()
    .describe(
      'Destination scope: "settings" (default, opens TideHand Settings) or "executor_inspector" (opens the current BOT or Flow right inspector).',
    ),
  page: z
    .enum(SETTINGS_PLACE_IDS as [SettingsPlaceId, ...SettingsPlaceId[]])
    .optional()
    .describe('Exact TideHand Settings page ID from app_capabilities (required when scope="settings").'),
  target: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .optional()
    .describe(
      'Optional exact setting row anchor ID from app_capabilities targets for this page (e.g., "local.computerUse").',
    ),
  section: z
    .enum([...EXECUTOR_INSPECTOR_SECTIONS] as [ExecutorInspectorSection, ...ExecutorInspectorSection[]])
    .optional()
    .describe(
      'Inspector section anchor when scope="executor_inspector" (permissions, shell, workspace, capabilities, automation).',
    ),
  focus: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .optional()
    .describe('Optional entity ID to focus on the target page (e.g., a model provider connection ID).'),
  action: z
    .enum(['add', 'focus_credential'])
    .optional()
    .describe('Optional safe UI modal action (e.g., open Add Provider or focus credential editor).'),
  reason: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe('Optional concise explanation shown on the clickable Settings link row.'),
});

export const APP_CAPABILITIES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'app_capabilities',
  domain: 'settings',
  description:
    'Unified read-only introspection for TideHand live runtime capabilities, settings controls, product features, and UI navigation guides.',
  guidance:
    'Call app_capabilities(scope="runtime") to inspect live capability switches, prerequisites, and exact fix links for this BOT/Flow; scope="control" (with optional section or query) before app_settings_update or open_settings_link; scope="product" for authoritative feature answers; scope="help" for step-by-step UI navigation.',
  searchAlias:
    'app capabilities settings runtime permissions trusted computer use browser shell ssh android skills mcp preferences theme appearance dark mode light mode language notifications shortcuts bot model config product help guide',
  schema: appCapabilitiesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const APP_SETTINGS_UPDATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'app_settings_update',
  domain: 'settings',
  description:
    'Update safe TideHand product settings (appearance, language, notifications, shortcuts, current BOT profile/one-way tightening, desktop behavior, current BOT model, or existing MCP/Skill bindings & enablement).',
  guidance:
    'Always inspect allowed values via app_capabilities(scope="control", section=...) first. Tier-1 changes (appearance, language, notifications, shortcuts, current BOT name/summary/tightening, unbinding/disabling MCP or Skills) apply directly with one-click Undo in Standard/Trusted mode. Tier-2 changes (desktop_behavior, bot_model, binding/enabling MCP or Skills) ask for user confirmation. Never pass secrets, move credentialed MCP endpoints, or attempt to widen permissions.',
  searchAlias:
    'update setting change theme dark light accent font size icon language chinese english notifications shortcuts rename bot tighten permission switch model mcp skill bind unbind enable disable',
  schema: updateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
});

export const APP_SETTINGS_RESET_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'app_settings_reset',
  domain: 'settings',
  description:
    'Reset a safe TideHand settings section (appearance, notifications, or shortcuts) back to factory defaults with one-click Undo.',
  guidance:
    'Resets only preference values for appearance, notifications, or shortcuts. Never deletes memories, conversations, Flows, or credentials.',
  searchAlias: 'reset settings restore defaults appearance notifications shortcuts',
  schema: resetSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
});

export const OPEN_SETTINGS_LINK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'open_settings_link',
  domain: 'settings',
  description:
    'Render a clickable direct link to a real TideHand Settings page or the current BOT/Flow inspector for settings the user should configure themselves (Trusted mode, Shell, Computer Use, Browser, API keys, remote pairing, channels, MCP, Skills).',
  guidance:
    'Use open_settings_link instead of guessing menu paths whenever a capability is disabled, owner-UI-only, or requires user action. Use scope="executor_inspector" with section="permissions"|"shell"|"workspace"|"capabilities"|"automation" for per-BOT/Flow settings, or scope="settings" (default) with page and optional target for global Settings.',
  searchAlias:
    'open settings link navigate menu inspector permissions trusted shell computer use api key remote pairing channels mcp skills voice usage diagnostics',
  schema: openSettingsLinkSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SETTINGS_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  APP_SETTINGS_RESET_SPEC,
  OPEN_SETTINGS_LINK_SPEC,
];

export const SETTINGS_TOOL_NAMES = new Set(SETTINGS_TOOL_SPECS.map((spec) => spec.name));

/**
 * Recursively rejects payloads containing secret-like property names so credentials
 * never transit through product settings tools.
 */
export function assertNoSecretFields(value: unknown, path = ''): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecretFields(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const fieldPath = path ? `${path}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: fieldPath,
        reason:
          'Credentials, API keys, and tokens must never be passed through settings tools. Use open_settings_link to direct the user to Settings.',
      });
    }
    assertNoSecretFields(nested, fieldPath);
  }
}

/**
 * Checks whether the current BOT has unreviewed non-owner memory taint.
 * Uses a memory-change taint guard to block cross-session indirect
 * prompt injection from escalating into global product settings writes.
 */
export function isBotMemoryTainted(store: Store, botId: string): boolean {
  const bot = store.get<StoredBot>('bots', botId);
  if (bot?.settingsWriteTaintedBy) return true;
  const candidates = store.list<MemoryCandidateRecord>('memory_candidates');
  return candidates.some((row) => row.botId === botId && row.status === 'pending' && row.nonOwnerOrigin === true);
}

/**
 * Enforces owner-only interactive 1:1 provenance before any product settings mutation.
 */
export function assertOwnerSettingsWrite(store: Store, run: Run, nonOwnerRun: boolean, section: string): void {
  if (run.request.executor.kind !== 'bot' || run.request.trigger !== 'bot_message') {
    throw new HostError('SETTINGS_NON_INTERACTIVE_FORBIDDEN', {
      section,
      trigger: run.request.trigger,
      reason: 'Product settings can only be changed during an interactive 1:1 BOT conversation.',
    });
  }
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
  if (isGroupChannel || isNativeGroupChat) {
    throw new HostError('SETTINGS_GROUP_FORBIDDEN', {
      section,
      reason: 'Product settings cannot be changed from group chats.',
    });
  }
  const originKind = typeof run.request.origin?.kind === 'string' ? run.request.origin.kind : '';
  if (originKind === 'webhook' || originKind === 'schedule') {
    throw new HostError('SETTINGS_NON_INTERACTIVE_FORBIDDEN', {
      section,
      originKind,
      reason: 'Automated triggers cannot modify product settings.',
    });
  }
  const isNonOwnerChannel = run.request.origin?.kind === 'channel' && run.request.origin?.isOwner !== true;
  if (nonOwnerRun || isNonOwnerChannel) {
    throw new HostError('SETTINGS_OWNER_REQUIRED', {
      section,
      reason: 'Only the host owner can change product settings.',
    });
  }
  const isGlobalSection = section !== 'bot' && section !== 'bot_model';
  if (isGlobalSection && isBotMemoryTainted(store, run.request.executor.id)) {
    throw new HostError('SETTINGS_MEMORY_TAINTED', {
      section,
      botId: run.request.executor.id,
      reason:
        'Global settings writes are paused for this BOT until unreviewed non-owner memory items are reviewed by the owner.',
    });
  }
}

function stripAppearanceVersion(pref: AppearancePreference): Data {
  const { version: _ignored, ...rest } = pref;
  return { ...rest };
}

function summarizePatchKeys(section: string, patch: Data): string {
  const entries = Object.entries(patch)
    .slice(0, 3)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  const suffix = Object.keys(patch).length > 3 ? `, +${Object.keys(patch).length - 3} more` : '';
  return `${section}: ${entries.join(', ')}${suffix}`;
}

function validateModelSelection(raw: unknown, models: RedactedModelSummary | undefined): ModelSelection | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_FIELD', {
      field: 'selection',
      reason: 'Must be a valid ModelSelection object or null.',
    });
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim() : undefined;
  const fast = typeof obj.fast === 'boolean' ? obj.fast : undefined;
  const common = {
    ...(effort ? { effort } : {}),
    ...(fast !== undefined ? { fast } : {}),
  };
  if (kind === 'direct') {
    const connectionId = typeof obj.connectionId === 'string' ? obj.connectionId.trim() : '';
    const modelId = typeof obj.modelId === 'string' ? obj.modelId.trim() : '';
    if (!connectionId || !modelId) {
      throw new HostError('INVALID_FIELD', {
        field: 'selection',
        reason: 'direct selection requires connectionId and modelId.',
      });
    }
    if (models) {
      const conn = models.connections.find((c) => c.id === connectionId);
      if (!conn) throw new HostError('MODEL_CONNECTION_NOT_FOUND', { connectionId });
      if (!conn.enabled) throw new HostError('MODEL_CONNECTION_DISABLED', { connectionId });
    }
    return { kind: 'direct', connectionId, modelId, ...common };
  }
  if (kind === 'modelRoute') {
    const routeId = typeof obj.routeId === 'string' ? obj.routeId.trim() : '';
    if (!routeId) {
      throw new HostError('INVALID_FIELD', { field: 'selection', reason: 'modelRoute selection requires routeId.' });
    }
    if (models && !models.routes.some((r) => r.id === routeId)) {
      throw new HostError('MODEL_ROUTE_NOT_FOUND', { routeId });
    }
    return { kind: 'modelRoute', routeId, ...common };
  }
  if (kind === 'providerRoute') {
    const routeId = typeof obj.routeId === 'string' ? obj.routeId.trim() : '';
    const modelKey = typeof obj.modelKey === 'string' ? obj.modelKey.trim() : '';
    if (!routeId || !modelKey) {
      throw new HostError('INVALID_FIELD', {
        field: 'selection',
        reason: 'providerRoute selection requires routeId and modelKey.',
      });
    }
    if (models && !models.routes.some((r) => r.id === routeId)) {
      throw new HostError('MODEL_ROUTE_NOT_FOUND', { routeId });
    }
    return { kind: 'providerRoute', routeId, modelKey, ...common };
  }
  throw new HostError('INVALID_FIELD', {
    field: 'selection.kind',
    reason: 'Expected one of: direct, modelRoute, providerRoute (or null to inherit default).',
  });
}

function buildSectionDiscovery(
  store: Store,
  run: Run,
  section: DiscoverSection,
  bridge: SettingsBridge | undefined,
  capabilities?: CapabilityControlDeps,
): Data {
  if (section === 'appearance') {
    const snap = bridge?.getAppearance?.();
    return {
      section: 'appearance',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/appearance',
      available: Boolean(snap),
      current: snap?.preference ?? null,
      defaults: stripAppearanceVersion(DEFAULT_APPEARANCE_PREFERENCE),
      allowed: {
        mode: APPEARANCE_MODES,
        themeId: snap ? snap.themes.map((t) => t.id) : BUILTIN_THEME_PRESET_IDS,
        accent: ACCENT_PRESET_IDS,
        appIcon: APP_ICON_IDS,
        fontSize: FONT_SIZE_PRESETS,
        density: DENSITY_PRESETS,
        contrast: CONTRAST_MODES,
        motion: MOTION_MODES,
        interfaceFont: 'string | null (safe font family name, or null for Geist default)',
        codeFont: 'string | null (safe monospace font family name, or null for default)',
        chatWidth: CHAT_WIDTH_PRESETS,
        sidebarVibrancy: 'boolean (macOS only)',
      },
    };
  }
  if (section === 'language') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'language',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/general',
      available: Boolean(desk),
      current: desk ? { language: desk.effectiveLanguage } : null,
      defaults: { language: 'en' },
      allowed: { language: ['en', 'zh-CN'] },
    };
  }
  if (section === 'notifications') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'notifications',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/notifications',
      available: Boolean(desk),
      current: desk?.notifications ?? null,
      defaults: DEFAULT_DESKTOP_NOTIFICATIONS,
      allowed: {
        approval: 'boolean',
        completion: 'boolean',
        failure: 'boolean',
        sound: 'boolean',
        summarize: 'boolean',
      },
    };
  }
  if (section === 'shortcuts') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'shortcuts',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/shortcuts',
      available: Boolean(desk),
      current: desk?.shortcuts ?? null,
      defaults: {},
      allowed: {
        keys: [...ALLOWED_SHORTCUT_IDS],
        value: 'non-empty shortcut string (max 40 chars) or null to reset individual key',
      },
    };
  }
  if (section === 'desktop_behavior') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'desktop_behavior',
      tier: 'confirm',
      effective: 'immediate',
      settingsPath: 'settings/general',
      available: Boolean(desk),
      current: desk?.behavior ?? null,
      defaults: DEFAULT_DESKTOP_BEHAVIOR,
      allowed: {
        keepRunningInBackground: 'boolean',
        preventSleepDuringRuns: 'boolean',
      },
    };
  }
  if (section === 'bot') {
    const bot = run.request.executor.kind === 'bot' ? store.get<StoredBot>('bots', run.request.executor.id) : undefined;
    const reviewSettings = bot
      ? store.get<Item & { enabled?: boolean; cadence?: string }>('memory_review_settings', bot.id)
      : undefined;
    return {
      section: 'bot',
      tier: 'direct_undo',
      effective: 'next_turn',
      available: Boolean(bot),
      current: bot
        ? {
            id: bot.id,
            name: bot.name,
            summary: bot.summary ?? null,
            permissionPolicy: bot.permissionPolicy ?? 'workspace_auto',
            allowShell: bot.allowShell !== false,
            autoCompactThreshold: bot.autoCompactThreshold ?? 0.8,
            memoryReviewEnabled: reviewSettings?.enabled ?? false,
            memoryReviewCadence: reviewSettings?.cadence ?? 'daily',
            selection: bot.selection ?? null,
          }
        : null,
      allowed: {
        name: 'string (1..120 chars)',
        summary: 'string (max 240 chars) | null',
        permissionPolicy: 'one-way tightening ONLY (trusted -> workspace_auto -> ask); widening is forbidden',
        allowShell: 'false ONLY (one-way tightening; enabling shell is forbidden)',
        autoCompactThreshold: 'number (0.60..0.90) | null',
        memoryReviewEnabled: 'boolean',
        memoryReviewCadence: 'daily | weekly | biweekly | monthly | off',
      },
      modelSwitchSection: 'bot_model (Tier 2 confirmation required; accepts selection or null)',
    };
  }
  if (section === 'user_profile') {
    const profile = store.get<Item & { version?: number; text?: string; updatedAt?: number }>(
      'global_user_profile',
      'owner',
    );
    const text = typeof profile?.text === 'string' ? profile.text : '';
    return {
      section: 'user_profile',
      tier: 'direct_undo',
      effective: 'next_turn',
      available: true,
      current: {
        version: profile?.version ?? 0,
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        maxBytes: 2048,
        updatedAt: profile?.updatedAt ?? 0,
      },
      allowed: {
        text: 'string (UTF-8 <= 2048 bytes, owner-only cross-BOT preferences, never include secrets)',
      },
    };
  }
  if (section === 'diagnostics') {
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const allRuns = store.list<Run>('runs');
    const activeRuns = allRuns.filter(
      (r) =>
        r.status === 'queued' ||
        r.status === 'preparing' ||
        r.status === 'dispatching' ||
        r.status === 'running' ||
        r.status === 'waiting_input' ||
        r.status === 'waiting_approval',
    );
    const recentFailures = allRuns.filter(
      (r) => (r.status === 'failed' || r.status === 'interrupted') && (r.endedAt ?? r.createdAt) >= dayAgo,
    );
    const errorCounts: Record<string, number> = {};
    for (const r of recentFailures) {
      const code = typeof r.error === 'string' && r.error ? r.error : 'UNKNOWN';
      errorCounts[code] = (errorCounts[code] ?? 0) + 1;
    }
    const activeAsyncTasks = store
      .list<Item & { status?: string }>('async_bot_tasks')
      .filter(
        (t) =>
          t.status !== 'succeeded' &&
          t.status !== 'partial' &&
          t.status !== 'failed' &&
          t.status !== 'cancelled' &&
          t.status !== 'interrupted',
      ).length;
    return {
      section: 'diagnostics',
      tier: 'read_only',
      settingsPath: 'settings/diagnostics',
      available: true,
      current: {
        platform: process.platform,
        activeRunCount: activeRuns.length,
        activeAsyncTaskCount: activeAsyncTasks,
        recentFailureCount24h: recentFailures.length,
        topErrorCodes24h: Object.entries(errorCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([code, count]) => ({ code, count })),
      },
    };
  }
  if (section === 'usage') {
    const now = Date.now();
    const sevenDaysAgo = now - 7 * 86_400_000;
    const recentRuns = store.list<Run>('runs').filter((r) => r.createdAt >= sevenDaysAgo && r.usage);
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    for (const r of recentRuns) {
      inputTokens += r.usage?.inputTokens ?? 0;
      outputTokens += r.usage?.outputTokens ?? 0;
      reasoningTokens += r.usage?.reasoningTokens ?? 0;
    }
    return {
      section: 'usage',
      tier: 'read_only',
      settingsPath: 'settings/usage',
      available: true,
      current: {
        windowDays: 7,
        runCount: recentRuns.length,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens: inputTokens + outputTokens + reasoningTokens,
      },
    };
  }
  if (section === 'quota') {
    const connections = new Map(
      store.list<Item & { name?: string; kind?: string; enabled?: boolean }>('model_connections').map((c) => [c.id, c]),
    );
    const entries = store
      .list<
        Item & {
          connectionId?: string;
          observedAt?: number;
          blocked?: boolean;
          windows?: Array<{ remaining?: number; resetsAt?: number; minutes?: number }>;
        }
      >('model_connection_quota')
      .map((row) => {
        const conn = connections.get(row.connectionId ?? row.id);
        return {
          connectionId: row.connectionId ?? row.id,
          connectionName: conn?.name ?? row.id,
          kind: conn?.kind,
          blocked: row.blocked === true,
          observedAt: row.observedAt,
          windows: Array.isArray(row.windows)
            ? row.windows.map((w) => ({
                remainingPercent: w.remaining,
                resetsAt: w.resetsAt,
                minutes: w.minutes,
              }))
            : [],
        };
      });
    return {
      section: 'quota',
      tier: 'read_only',
      settingsPath: 'settings/usage',
      available: true,
      current: { connections: entries },
    };
  }
  if (section === 'models') {
    const redacted = bridge?.listModelsRedacted?.();
    return {
      section: 'models',
      tier: 'owner_ui_only',
      settingsPath: 'settings/models',
      available: Boolean(redacted),
      note: 'Read-only redacted catalog (no credentials). To switch this BOT to an existing model/route, call app_settings_update with section="bot_model". To add providers or API keys, call open_settings_link(page="models").',
      ...(redacted ?? { connections: [], routes: [] }),
    };
  }
  if (section === 'mcp') {
    return buildMcpDiscovery(store, run.request.executor.id);
  }
  if (section === 'skills') {
    return buildSkillsDiscovery(store, run.request.executor.id, capabilities?.skills);
  }
  if (section === 'browser') {
    const view = bridge?.getBrowserSettings?.();
    const bot =
      run.request.executor.kind === 'bot'
        ? store.get<StoredBot & { browserProfile?: unknown }>('bots', run.request.executor.id)
        : undefined;
    return {
      section: 'browser',
      tier: 'owner_ui_only',
      settingsPath: 'settings/mcp/local',
      available: Boolean(view),
      note: 'Built-in browser settings and Profile management are owner-UI controlled. Call open_settings_link(page="browser") to direct the user to Settings -> Local Capabilities -> Built-in Browser.',
      current: view
        ? {
            enabled: view.enabled,
            engine: view.engine,
            allowLocalhost: view.allowLocalhost,
            allowedDomains: view.allowedDomains,
            running: view.running,
            humanTakeover: view.humanTakeover,
            profiles: view.profiles.map((p) => ({
              id: p.id,
              name: p.name,
              color: p.color,
              isDefault: p.isDefault,
              boundExecutorCount: p.boundExecutorCount,
              running: p.running,
            })),
            currentBotProfile: bot?.browserProfile ?? { mode: 'default' },
          }
        : null,
    };
  }
  if (section === 'computer_use') {
    const view = bridge?.getComputerUseSettings?.();
    return {
      section: 'computer_use',
      tier: 'owner_ui_only',
      settingsPath: 'settings/mcp/local?target=local.computerUse',
      available: Boolean(view),
      note: 'Computer Use (macOS desktop GUI automation) is owner-UI controlled. Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) to guide the user.',
      current: view ?? null,
    };
  }
  return {
    section: 'places',
    places: searchSettingsPlaces(undefined, 20).map((place) => {
      const en = resolveSettingsPlaceText(place, 'en');
      return {
        id: place.id,
        path: place.path,
        title: en.title,
        policy: place.policy,
        summary: en.summary,
        ...(place.aiSections ? { aiSections: place.aiSections } : {}),
      };
    }),
  };
}

export interface ExecuteSettingsToolDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove?: boolean;
  saveUserProfile?: (input: { text: string; expectedVersion?: number }) => {
    version: number;
    text: string;
    bytes: number;
    maxBytes: number;
  };
  countConfirmedSettingsWrites: () => number;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
    },
  ) => Promise<void>;
  bridge?: SettingsBridge;
  bots?: () => Bots;
  capabilities?: CapabilityControlDeps;
  capabilitySnapshot?: CapabilitySnapshot;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    settingsPath?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export async function executeSettingsTool(deps: ExecuteSettingsToolDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    nonOwnerRun,
    directApplyAllowed,
    trustedAutoApprove,
    saveUserProfile,
    countConfirmedSettingsWrites,
    approve,
    bridge,
    bots,
    capabilities,
    capabilitySnapshot,
    recordControlAction,
  } = deps;
  const run = execution.run;
  const botId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;

  if (name === APP_CAPABILITIES_SPEC.name) {
    const parsed = parseToolArguments(name, appCapabilitiesSchema, input, APP_CAPABILITIES_SPEC.inputSchema);
    intent();
    const resolvedScope = parsed.scope ?? (parsed.section ? 'control' : 'runtime');

    if (resolvedScope === 'runtime') {
      const items = capabilitySnapshot ? [...capabilitySnapshot.capabilities] : [];
      const queryLower = parsed.query?.trim().toLowerCase() ?? '';
      let filtered = items;
      if (parsed.capabilityId) {
        const wanted = parsed.capabilityId.trim().toLowerCase();
        filtered = filtered.filter((item) => item.id.toLowerCase() === wanted);
      }
      if (parsed.onlyUnavailable === true) {
        filtered = filtered.filter((item) => !item.ready);
      }
      if (queryLower) {
        filtered = filtered.filter(
          (item) =>
            item.id.toLowerCase().includes(queryLower) ||
            item.title.toLowerCase().includes(queryLower) ||
            item.status.toLowerCase().includes(queryLower) ||
            (item.reason?.toLowerCase().includes(queryLower) ?? false),
        );
      }
      return {
        scope: 'runtime',
        fingerprint: capabilitySnapshot?.fingerprint ?? null,
        permissionPolicy: capabilitySnapshot?.permissionPolicy ?? null,
        trustedEffective: capabilitySnapshot?.trustedEffective ?? false,
        allowShell: capabilitySnapshot?.allowShell ?? false,
        workspaceBound: capabilitySnapshot?.workspaceBound ?? false,
        planMode: capabilitySnapshot?.planMode ?? false,
        platform: process.platform,
        executor: capabilitySnapshot
          ? { kind: capabilitySnapshot.executorKind, id: capabilitySnapshot.executorId }
          : run.request.executor,
        capabilities: filtered.map((item) => ({
          id: item.id,
          title: item.title,
          tier: item.tier,
          scope: item.scope,
          ready: item.ready,
          status: item.status,
          ...(item.reason ? { reason: item.reason } : {}),
          ...(item.missingOsPermissions?.length ? { missingOsPermissions: item.missingOsPermissions } : {}),
          ...(item.systemSkillId ? { systemSkillId: item.systemSkillId } : {}),
          ...(item.fixLink ? { fixLink: toSuggestedCapabilityLink(item.fixLink) } : {}),
        })),
        hint: 'When a capability is not ready and has a fixLink, call open_settings_link with that scope/page/target/section so the user can jump directly to the exact control.',
      };
    }

    if (resolvedScope === 'product') {
      if (parsed.capabilityId) {
        const exact = findProductCapability(parsed.capabilityId);
        return {
          scope: 'product',
          feature: exact ?? null,
          ...(exact ? {} : { availableIds: PRODUCT_CAPABILITIES.map((item) => item.key) }),
        };
      }
      const q = parsed.query?.trim().toLowerCase() ?? '';
      const features = q
        ? PRODUCT_CAPABILITIES.filter((item) => {
            const hay = `${item.key} ${item.title} ${item.detail}`.toLowerCase();
            return q
              .split(/[\s,，、/]+/)
              .filter(Boolean)
              .some((tok) => hay.includes(tok));
          })
        : [...PRODUCT_CAPABILITIES];
      return {
        scope: 'product',
        query: parsed.query ?? null,
        features,
      };
    }

    if (resolvedScope === 'help') {
      if (parsed.capabilityId) {
        const exact = findProductHelp(parsed.capabilityId);
        return {
          scope: 'help',
          guide: exact ?? null,
          ...(exact ? {} : { availableIds: PRODUCT_HELP_DOCS.map((item) => item.key) }),
        };
      }
      return {
        scope: 'help',
        query: parsed.query ?? null,
        guides: searchProductHelp(parsed.query),
      };
    }

    // scope === 'control'
    if (parsed.section) {
      return {
        scope: 'control',
        ...buildSectionDiscovery(store, run, parsed.section, bridge, capabilities),
      };
    }
    const matchedPlaces = searchSettingsPlaces(parsed.query, 6);
    const matchedControls = searchControlCatalog(parsed.query, 8);
    return {
      scope: 'control',
      query: parsed.query ?? null,
      matchedControls,
      writableSections: [
        { section: 'appearance', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/appearance' },
        { section: 'language', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/general' },
        {
          section: 'notifications',
          tier: 'direct_undo',
          effective: 'immediate',
          settingsPath: 'settings/notifications',
        },
        { section: 'shortcuts', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/shortcuts' },
        {
          section: 'bot',
          tier: 'direct_undo',
          effective: 'next_turn',
          note: 'Current BOT name, summary, and one-way permission tightening only',
        },
        { section: 'desktop_behavior', tier: 'confirm', effective: 'immediate', settingsPath: 'settings/general' },
        { section: 'bot_model', tier: 'confirm', effective: 'next_turn', settingsPath: 'settings/models' },
        {
          section: 'mcp',
          tier: 'confirm',
          effective: 'next_turn',
          settingsPath: 'settings/mcp',
          note: 'Probe/unbind/disable (Tier 1) or bind/enable with probe (Tier 2) on existing servers',
        },
        {
          section: 'skills',
          tier: 'confirm',
          effective: 'next_turn',
          settingsPath: 'settings/skills',
          note: 'Unbind/disable (Tier 1) or bind/enable (Tier 2) on existing local Skills',
        },
      ],
      matchedPlaces: matchedPlaces.map((place) => {
        const en = resolveSettingsPlaceText(place, 'en');
        const targets = getAnchorsForSettingsPlace(place.id);
        return {
          id: place.id,
          path: place.path,
          title: en.title,
          policy: place.policy,
          summary: en.summary,
          ...(targets.length > 0 ? { targets } : {}),
          ...(place.aiSections ? { aiSections: place.aiSections } : {}),
        };
      }),
      hint: 'Pass scope="control", section="<name>" to app_capabilities to inspect exact current values and allowed fields, or call open_settings_link(scope="settings"|"executor_inspector", ...) to guide the user.',
    };
  }

  if (name === OPEN_SETTINGS_LINK_SPEC.name) {
    const parsed = parseToolArguments(name, openSettingsLinkSchema, input, OPEN_SETTINGS_LINK_SPEC.inputSchema);
    const linkScope = parsed.scope ?? (parsed.section && !parsed.page ? 'executor_inspector' : 'settings');

    if (linkScope === 'executor_inspector') {
      if (!parsed.section || !isExecutorInspectorSection(parsed.section)) {
        throw new HostError('INVALID_FIELD', {
          field: 'section',
          value: parsed.section ?? null,
          reason: `Expected one of: ${EXECUTOR_INSPECTOR_SECTIONS.join(', ')}.`,
        });
      }
      const executorKind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
      const executorId = run.request.executor.id;
      const routePath = buildExecutorInspectorRoutePath({ kind: executorKind, id: executorId }, parsed.section);
      if (!isValidExecutorInspectorRoutePath(routePath)) {
        throw new HostError('INVALID_FIELD', { field: 'section', value: parsed.section });
      }
      const currentBot = executorKind === 'bot' ? store.get<StoredBot>('bots', executorId) : undefined;
      const sectionTitles: Record<ExecutorInspectorSection, string> = {
        permissions: 'Permissions & Safety',
        shell: 'Shell Execution',
        workspace: 'Workspace & Folders',
        capabilities: 'Apps & Skills',
        automation: 'Automation',
      };
      const sectionTitle = sectionTitles[parsed.section];
      const executorLabel = executorKind === 'flow' ? 'Flow Inspector' : 'BOT Inspector';
      const summary = parsed.reason
        ? `${executorLabel} · ${sectionTitle} — ${parsed.reason}`
        : `Open ${executorLabel} · ${sectionTitle}`;

      let watchCondition: Data | undefined;
      if (parsed.section === 'permissions') {
        watchCondition = {
          kind: 'permission_policy_upgraded',
          executorKind,
          executorId,
          fromPolicy: currentBot?.permissionPolicy ?? 'workspace_auto',
        };
      } else if (parsed.section === 'shell') {
        watchCondition = { kind: 'shell_enabled', executorKind, executorId };
      } else if (parsed.section === 'workspace') {
        watchCondition = { kind: 'workspace_bound', executorKind, executorId };
      } else if (parsed.section === 'capabilities') {
        watchCondition = {
          kind: 'capability_ready',
          capabilityId: 'capabilities',
          executorKind,
          executorId,
        };
      }

      intent();
      const action =
        run.request.executor.kind === 'bot'
          ? recordControlAction?.({
              runId: run.id,
              botId,
              sessionId,
              kind: 'settings_link',
              targetId: `inspector:${parsed.section}`,
              targetName: `${executorLabel} · ${sectionTitle}`,
              summary,
              settingsPath: routePath,
              afterSnapshot: {
                scope: 'executor_inspector',
                section: parsed.section,
                ...(watchCondition ? { watchCondition } : {}),
              },
              afterVersion: 1,
            })
          : undefined;
      return {
        ok: true,
        scope: 'executor_inspector',
        section: parsed.section,
        settingsPath: routePath,
        title: `${executorLabel} · ${sectionTitle}`,
        policy: 'owner_ui_only',
        ...(action ? { controlActionId: action.id } : {}),
      };
    }

    if (!parsed.page || !isSettingsPlaceId(parsed.page)) {
      throw new HostError('INVALID_FIELD', { field: 'page', value: parsed.page ?? null });
    }
    const place = findSettingsPlace(parsed.page);
    const placeEn = resolveSettingsPlaceText(place, 'en');
    const built = buildSettingsRoutePath(place.id, {
      target: parsed.target,
      focus: parsed.focus,
      action: parsed.action,
    });
    const settingsPath = isValidSettingsRoutePath(built.path) ? built.path : place.path;
    const executorKind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
    const executorId = run.request.executor.id;
    let watchCondition: Data | undefined;
    if (parsed.target === 'local.computerUse') {
      watchCondition = { kind: 'capability_ready', capabilityId: 'computer_use', executorKind, executorId };
    } else if (parsed.target === 'permissions.sshTools') {
      watchCondition = { kind: 'capability_ready', capabilityId: 'ssh', executorKind, executorId };
    } else if (place.id === 'browser') {
      watchCondition = { kind: 'capability_ready', capabilityId: 'browser', executorKind, executorId };
    } else if (place.id === 'skills') {
      watchCondition = { kind: 'capability_ready', capabilityId: 'skills', executorKind, executorId };
    } else if (place.id === 'mcp') {
      watchCondition = { kind: 'capability_ready', capabilityId: 'mcp', executorKind, executorId };
    }

    intent();
    const summary = parsed.reason ? `${placeEn.title} — ${parsed.reason}` : `Open Settings · ${placeEn.title}`;
    const action =
      run.request.executor.kind === 'bot'
        ? recordControlAction?.({
            runId: run.id,
            botId,
            sessionId,
            kind: 'settings_link',
            targetId: place.id,
            targetName: placeEn.title,
            summary,
            settingsPath,
            ...(watchCondition ? { afterSnapshot: { scope: 'settings', watchCondition } } : {}),
            afterVersion: 1,
          })
        : undefined;
    return {
      ok: true,
      scope: 'settings',
      page: place.id,
      settingsPath,
      title: placeEn.title,
      policy: place.policy,
      ...(parsed.target
        ? { target: built.targetAccepted ? parsed.target : undefined, targetAccepted: built.targetAccepted }
        : {}),
      ...(action ? { controlActionId: action.id } : {}),
    };
  }

  if (name === APP_SETTINGS_RESET_SPEC.name) {
    const parsed = parseToolArguments(name, resetSchema, input, APP_SETTINGS_RESET_SPEC.inputSchema);
    assertOwnerSettingsWrite(store, run, nonOwnerRun, parsed.section);
    if (countConfirmedSettingsWrites() >= SETTINGS_WRITE_BUDGET) {
      throw new HostError('SETTINGS_WRITE_BUDGET_EXCEEDED', { limit: SETTINGS_WRITE_BUDGET });
    }
    if (parsed.section === 'appearance') {
      if (!bridge?.getAppearance || !bridge?.resetAppearance) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section: parsed.section });
      }
      const before = bridge.getAppearance();
      if (!directApplyAllowed) {
        await approve(
          name,
          { section: 'appearance', action: 'reset_to_defaults' },
          {
            destinationOverride: 'Settings · Appearance',
            riskLevel: 'low',
            approvalType: 'settings_action',
          },
        );
      }
      intent();
      const after = bridge.resetAppearance();
      const controlAction = recordControlAction?.({
        runId: run.id,
        botId,
        sessionId,
        kind: 'app_settings_reset',
        targetId: 'appearance',
        targetName: 'Appearance',
        summary: 'Reset appearance settings to defaults',
        settingsPath: 'settings/appearance',
        beforeSnapshot: stripAppearanceVersion(before.preference),
        afterSnapshot: stripAppearanceVersion(after.preference),
        afterVersion: after.preference.version,
      });
      return {
        ok: true,
        section: 'appearance',
        reset: true,
        effective: 'immediate' satisfies SettingsEffectiveTiming,
        settingsPath: 'settings/appearance',
        applied: after.preference,
        ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
      };
    }

    if (!bridge?.getDesktopSettings || !bridge?.resetDesktopSection) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section: parsed.section });
    }
    const before = bridge.getDesktopSettings();
    const settingsPath = parsed.section === 'notifications' ? 'settings/notifications' : 'settings/shortcuts';
    const label = parsed.section === 'notifications' ? 'Notifications' : 'Shortcuts';
    if (!directApplyAllowed) {
      await approve(
        name,
        { section: parsed.section, action: 'reset_to_defaults' },
        {
          destinationOverride: `Settings · ${label}`,
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.resetDesktopSection(parsed.section, before.version);
    const beforeSnapshot =
      parsed.section === 'notifications'
        ? { notifications: { ...before.notifications } }
        : { shortcuts: { ...before.shortcuts } };
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_reset',
      targetId: parsed.section,
      targetName: label,
      summary: `Reset ${parsed.section} to defaults`,
      settingsPath,
      beforeSnapshot,
      afterVersion: after.version,
    });
    return {
      ok: true,
      section: parsed.section,
      reset: true,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath,
      applied: parsed.section === 'notifications' ? after.notifications : after.shortcuts,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  // APP_SETTINGS_UPDATE_SPEC
  const parsed = parseToolArguments(name, updateSchema, input, APP_SETTINGS_UPDATE_SPEC.inputSchema);
  assertNoSecretFields(parsed.patch);

  const normalizedSection = parsed.section.trim();
  const tier0Page = TIER0_OWNER_UI_SECTIONS[normalizedSection];
  if (tier0Page) {
    const place = findSettingsPlace(tier0Page);
    const tier0Target = TIER0_OWNER_UI_TARGETS[normalizedSection];
    throw new HostError('SETTINGS_OWNER_UI_ONLY', {
      section: normalizedSection,
      page: place.id,
      ...(tier0Target ? { target: tier0Target } : {}),
      settingsPath: tier0Target ? `${place.path}?target=${tier0Target}` : place.path,
      reason: `Section "${normalizedSection}" can only be changed directly by the user in Settings (${resolveSettingsPlaceText(place, 'en').title}).`,
      next: tier0Target
        ? `Call open_settings_link({ scope: "settings", page: "${place.id}", target: "${tier0Target}" }) to guide the user directly.`
        : `Call open_settings_link({ scope: "settings", page: "${place.id}" }) to guide the user directly.`,
      suggestedLink: {
        scope: 'settings',
        page: place.id,
        ...(tier0Target ? { target: tier0Target } : {}),
        reason: `Open ${resolveSettingsPlaceText(place, 'en').title} to configure ${normalizedSection}.`,
      },
    });
  }

  const writableSections: ReadonlySet<string> = new Set<WritableSettingsSection>([
    'appearance',
    'language',
    'notifications',
    'shortcuts',
    'desktop_behavior',
    'bot',
    'bot_model',
    'user_profile',
    'mcp',
    'skills',
  ]);
  if (!writableSections.has(normalizedSection)) {
    throw new HostError('INVALID_FIELD', {
      field: 'section',
      value: normalizedSection,
      reason:
        'Expected one of: appearance, language, notifications, shortcuts, desktop_behavior, bot, bot_model, user_profile, mcp, skills.',
    });
  }

  const section = normalizedSection as WritableSettingsSection;
  assertOwnerSettingsWrite(store, run, nonOwnerRun, section);
  const isReadOnlyMcpProbe = section === 'mcp' && parsed.patch.action === 'test_connection';
  if (!isReadOnlyMcpProbe && countConfirmedSettingsWrites() >= SETTINGS_WRITE_BUDGET) {
    throw new HostError('SETTINGS_WRITE_BUDGET_EXCEEDED', { limit: SETTINGS_WRITE_BUDGET });
  }

  const patch = parsed.patch;
  if (Object.keys(patch).length === 0) {
    throw new HostError('INVALID_FIELD', {
      field: 'patch',
      reason: 'Patch must include at least one field to change.',
    });
  }

  if (section === 'user_profile') {
    const allowedKeys = new Set(['text']);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
    if (typeof patch.text !== 'string') {
      throw new HostError('INVALID_FIELD', { field: 'patch.text', reason: 'Expected string.' });
    }
    const trimmed = patch.text.trim();
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    if (bytes > 2048) {
      throw new HostError('USER_PROFILE_BUDGET_EXCEEDED', { bytes, maxBytes: 2048 });
    }
    const PROFILE_SECRET_GUARD_RE =
      /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[a-zA-Z0-9._-]{16,})\b|-----BEGIN\s+(?:[A-Z]+\s+)?PRIVATE\s+KEY-----/i;
    if (PROFILE_SECRET_GUARD_RE.test(trimmed)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: 'patch.text',
        reason: 'Global user profile must not contain API keys, tokens, or credentials.',
      });
    }
    const existing = store.get<Item & { version?: number; text?: string }>('global_user_profile', 'owner');
    const prevVersion = existing?.version ?? 0;
    const prevText = typeof existing?.text === 'string' ? existing.text : '';
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, textPreview: trimmed.slice(0, 240) },
        {
          destinationOverride: 'Global User Profile',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const saved = saveUserProfile
      ? saveUserProfile({ text: trimmed, expectedVersion: prevVersion })
      : store.put<Item & { id: 'owner'; version: number; text: string; updatedAt: number }>('global_user_profile', {
          id: 'owner',
          version: prevVersion + 1,
          text: trimmed,
          updatedAt: Date.now(),
        });
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'user_profile_update',
      targetId: 'owner',
      targetName: 'Global User Profile',
      summary: trimmed ? `Updated global user profile (${bytes} B)` : 'Cleared global user profile',
      beforeSnapshot: { text: prevText },
      afterSnapshot: { text: trimmed },
      afterVersion: saved.version,
    });
    return {
      ok: true,
      section,
      effective: 'next_turn' satisfies SettingsEffectiveTiming,
      applied: { text: trimmed, bytes },
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'mcp') {
    return executeMcpSettingsUpdate({
      store,
      mcp: capabilities?.mcp,
      skills: capabilities?.skills,
      bindMcpServer: capabilities?.bindMcpServer,
      unbindMcpServer: capabilities?.unbindMcpServer,
      runId: run.id,
      botId,
      sessionId,
      section: 'mcp',
      patch,
      directApplyAllowed,
      trustedAutoApprove,
      intent,
      approve,
      recordControlAction,
    });
  }

  if (section === 'skills') {
    return executeSkillSettingsUpdate({
      store,
      mcp: capabilities?.mcp,
      skills: capabilities?.skills,
      bindMcpServer: capabilities?.bindMcpServer,
      unbindMcpServer: capabilities?.unbindMcpServer,
      runId: run.id,
      botId,
      sessionId,
      section: 'skills',
      patch,
      directApplyAllowed,
      trustedAutoApprove,
      intent,
      approve,
      recordControlAction,
    });
  }

  if (section === 'appearance') {
    if (!bridge?.getAppearance || !bridge?.updateAppearance) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const before = bridge.getAppearance();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch },
        {
          destinationOverride: 'Settings · Appearance',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateAppearance(patch);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'appearance',
      targetName: 'Appearance',
      summary: `Updated ${summarizePatchKeys('appearance', patch)}`,
      settingsPath: 'settings/appearance',
      beforeSnapshot: stripAppearanceVersion(before.preference),
      afterSnapshot: stripAppearanceVersion(after.preference),
      afterVersion: after.preference.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/appearance',
      applied: patch,
      current: after.preference,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'language') {
    if (!bridge?.getDesktopSettings || !bridge?.setLanguage) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set(['language']);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
    const nextLang = patch.language;
    if (nextLang !== 'en' && nextLang !== 'zh-CN') {
      throw new HostError('INVALID_FIELD', { field: 'patch.language', reason: 'Expected "en" or "zh-CN".' });
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: { language: nextLang } },
        {
          destinationOverride: 'Settings · General',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.setLanguage(nextLang, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'language',
      targetName: 'Language',
      summary:
        nextLang === 'zh-CN'
          ? 'Switched interface language to Simplified Chinese'
          : 'Switched interface language to English',
      settingsPath: 'settings/general',
      beforeSnapshot: { language: before.effectiveLanguage },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/general',
      applied: { language: nextLang },
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'notifications') {
    if (!bridge?.getDesktopSettings || !bridge?.updateNotifications) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set(['approval', 'completion', 'failure', 'sound', 'summarize']);
    const cleanPatch: Partial<DesktopNotificationPreferences> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
      if (typeof val !== 'boolean')
        throw new HostError('INVALID_FIELD', { field: `patch.${key}`, reason: 'Expected boolean.' });
      cleanPatch[key as keyof DesktopNotificationPreferences] = val;
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Notifications',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateNotifications(cleanPatch, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'notifications',
      targetName: 'Notifications',
      summary: `Updated ${summarizePatchKeys('notifications', cleanPatch as Data)}`,
      settingsPath: 'settings/notifications',
      beforeSnapshot: { notifications: { ...before.notifications } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/notifications',
      applied: cleanPatch,
      current: after.notifications,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'shortcuts') {
    if (!bridge?.getDesktopSettings || !bridge?.updateShortcuts) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const cleanPatch: Record<string, string | null> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!ALLOWED_SHORTCUT_IDS.has(key)) {
        throw new HostError('INVALID_FIELD', {
          field: `patch.${key}`,
          reason: `Allowed shortcut keys: ${[...ALLOWED_SHORTCUT_IDS].join(', ')}`,
        });
      }
      if (val === null) {
        cleanPatch[key] = null;
      } else if (typeof val === 'string' && val.trim().length > 0 && val.trim().length <= 40) {
        cleanPatch[key] = val.trim();
      } else {
        throw new HostError('INVALID_FIELD', {
          field: `patch.${key}`,
          reason: 'Expected non-empty shortcut string (<=40 chars) or null.',
        });
      }
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Shortcuts',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateShortcuts(cleanPatch, true, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'shortcuts',
      targetName: 'Shortcuts',
      summary: `Updated ${summarizePatchKeys('shortcuts', cleanPatch)}`,
      settingsPath: 'settings/shortcuts',
      beforeSnapshot: { shortcuts: { ...before.shortcuts } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/shortcuts',
      applied: cleanPatch,
      current: after.shortcuts,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'desktop_behavior') {
    if (!bridge?.getDesktopSettings || !bridge?.updateBehavior) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set(['keepRunningInBackground', 'preventSleepDuringRuns']);
    const cleanPatch: Partial<DesktopBehavior> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
      if (typeof val !== 'boolean')
        throw new HostError('INVALID_FIELD', { field: `patch.${key}`, reason: 'Expected boolean.' });
      cleanPatch[key as keyof DesktopBehavior] = val;
    }
    const before = bridge.getDesktopSettings();
    if (!trustedAutoApprove) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Desktop Behavior',
          riskLevel: 'medium',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateBehavior(cleanPatch, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'desktop_behavior',
      targetName: 'Desktop Behavior',
      summary: `Updated ${summarizePatchKeys('desktop_behavior', cleanPatch as Data)}`,
      settingsPath: 'settings/general',
      beforeSnapshot: { behavior: { ...before.behavior } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/general',
      applied: cleanPatch,
      current: after.behavior,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // BOT-scoped settings (`bot` or `bot_model`): strictly scoped to the current BOT only.
  if (!bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
  const currentBot = store.get<StoredBot>('bots', botId);
  if (!currentBot || currentBot.archived) {
    throw new HostError('BOT_NOT_FOUND', { botId });
  }
  if (Object.hasOwn(patch, 'botId') || Object.hasOwn(patch, 'id')) {
    throw new HostError('INVALID_FIELD', {
      field: 'patch.botId',
      reason: 'Settings changes are strictly scoped to the current BOT; targeting another BOT is not allowed.',
    });
  }

  if (section === 'bot') {
    const allowedKeys = new Set([
      'name',
      'summary',
      'permissionPolicy',
      'allowShell',
      'autoCompactThreshold',
      'memoryReviewEnabled',
      'memoryReviewCadence',
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) {
        throw new HostError('INVALID_FIELD', {
          field: `patch.${key}`,
          reason:
            'Allowed bot fields: name, summary, permissionPolicy (tighten only), allowShell (false only), autoCompactThreshold (0.60..0.90), memoryReviewEnabled, memoryReviewCadence.',
        });
      }
    }
    const currentPolicy: ExecutorPermissionPolicy = currentBot.permissionPolicy ?? 'workspace_auto';
    let nextName = currentBot.name;
    let nextSummary: string | undefined = currentBot.summary;
    let nextPolicy: ExecutorPermissionPolicy = currentPolicy;
    let nextAllowShell = currentBot.allowShell !== false;
    let nextAutoCompactThreshold: number | undefined = currentBot.autoCompactThreshold;
    const validCadences = new Set(['daily', 'weekly', 'biweekly', 'monthly', 'off']);
    const existingReviewSettings = store.get<
      Item & {
        botId?: string;
        enabled?: boolean;
        version?: number;
        hour?: number;
        minute?: number;
        timezone?: string;
        sessionIds?: string[];
        autoAllChatSessions?: boolean;
        eventDriven?: boolean;
        cadence?: string;
        useBacklogGate?: boolean;
      }
    >('memory_review_settings', currentBot.id);
    let nextMemoryReviewEnabled = existingReviewSettings?.enabled ?? false;
    let nextMemoryReviewCadence = existingReviewSettings?.cadence ?? 'daily';
    const hasReviewPatch = Object.hasOwn(patch, 'memoryReviewEnabled') || Object.hasOwn(patch, 'memoryReviewCadence');

    if (Object.hasOwn(patch, 'name')) {
      if (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.trim().length > 120) {
        throw new HostError('INVALID_FIELD', {
          field: 'patch.name',
          reason: 'Expected non-empty string (<=120 chars).',
        });
      }
      nextName = patch.name.trim();
    }
    if (Object.hasOwn(patch, 'summary')) {
      if (patch.summary === null || patch.summary === '') {
        nextSummary = undefined;
      } else if (typeof patch.summary === 'string' && patch.summary.trim().length <= 240) {
        nextSummary = patch.summary.trim();
      } else {
        throw new HostError('INVALID_FIELD', {
          field: 'patch.summary',
          reason: 'Expected string (<=240 chars) or null.',
        });
      }
    }
    if (Object.hasOwn(patch, 'permissionPolicy')) {
      const target = patch.permissionPolicy;
      if (target !== 'ask' && target !== 'workspace_auto' && target !== 'trusted') {
        throw new HostError('INVALID_FIELD', {
          field: 'patch.permissionPolicy',
          reason: 'Expected ask, workspace_auto, or trusted.',
        });
      }
      // One-way ratchet invariant: AI may only tighten permissions, never widen them.
      if (POLICY_RANK[target] > POLICY_RANK[currentPolicy]) {
        throw new HostError('SETTINGS_PERMISSION_WIDEN_FORBIDDEN', {
          current: currentPolicy,
          requested: target,
          currentState: { permissionPolicy: currentPolicy },
          requiredState: { permissionPolicy: target },
          reason: 'AI cannot widen its own permission policy.',
          next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) so the user can change this BOT permission policy.',
          suggestedLink: {
            scope: 'executor_inspector',
            section: 'permissions',
            reason: `Switch permission policy to ${target} in BOT Inspector.`,
          },
        });
      }
      nextPolicy = target;
    }
    if (Object.hasOwn(patch, 'allowShell')) {
      if (typeof patch.allowShell !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'patch.allowShell', reason: 'Expected boolean.' });
      }
      if (patch.allowShell === true && currentBot.allowShell === false) {
        throw new HostError('SETTINGS_PERMISSION_WIDEN_FORBIDDEN', {
          field: 'allowShell',
          currentState: { allowShell: false },
          requiredState: { allowShell: true },
          reason: 'AI cannot enable shell execution for itself.',
          next: 'Call open_settings_link({ scope: "executor_inspector", section: "shell" }) so the user can enable Shell Execution.',
          suggestedLink: {
            scope: 'executor_inspector',
            section: 'shell',
            reason: 'Enable Shell Execution in BOT Inspector.',
          },
        });
      }
      nextAllowShell = patch.allowShell;
    }
    if (Object.hasOwn(patch, 'autoCompactThreshold')) {
      if (patch.autoCompactThreshold === null) {
        nextAutoCompactThreshold = undefined;
      } else if (
        typeof patch.autoCompactThreshold === 'number' &&
        Number.isFinite(patch.autoCompactThreshold) &&
        patch.autoCompactThreshold >= 0.6 &&
        patch.autoCompactThreshold <= 0.9
      ) {
        nextAutoCompactThreshold = Math.round(patch.autoCompactThreshold * 100) / 100;
      } else {
        throw new HostError('INVALID_FIELD', {
          field: 'patch.autoCompactThreshold',
          reason: 'Expected number between 0.60 and 0.90, or null.',
        });
      }
    }
    if (Object.hasOwn(patch, 'memoryReviewEnabled')) {
      if (typeof patch.memoryReviewEnabled !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'patch.memoryReviewEnabled', reason: 'Expected boolean.' });
      }
      nextMemoryReviewEnabled = patch.memoryReviewEnabled;
    }
    if (Object.hasOwn(patch, 'memoryReviewCadence')) {
      if (typeof patch.memoryReviewCadence !== 'string' || !validCadences.has(patch.memoryReviewCadence)) {
        throw new HostError('INVALID_FIELD', {
          field: 'patch.memoryReviewCadence',
          reason: 'Expected one of: daily, weekly, biweekly, monthly, off.',
        });
      }
      nextMemoryReviewCadence = patch.memoryReviewCadence;
    }

    if (!directApplyAllowed) {
      await approve(
        name,
        { section, botName: currentBot.name, patch },
        {
          destinationOverride: `BOT · ${currentBot.name}`,
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const beforeSnapshot: Data = {
      name: currentBot.name,
      summary: currentBot.summary ?? null,
      permissionPolicy: currentPolicy,
      allowShell: currentBot.allowShell !== false,
      autoCompactThreshold: currentBot.autoCompactThreshold ?? null,
      ...(hasReviewPatch
        ? {
            memoryReviewEnabled: existingReviewSettings?.enabled ?? false,
            memoryReviewCadence: existingReviewSettings?.cadence ?? 'daily',
          }
        : {}),
    };
    const saved = bots().handlers['bots.save']({
      id: currentBot.id,
      expectedVersion: currentBot.version,
      name: nextName,
      role: currentBot.role,
      summary: nextSummary ?? '',
      permissionPolicy: nextPolicy,
      allowShell: nextAllowShell,
      ...(Object.hasOwn(patch, 'autoCompactThreshold')
        ? { autoCompactThreshold: nextAutoCompactThreshold ?? null }
        : {}),
    }) as StoredBot;
    if (hasReviewPatch) {
      store.put('memory_review_settings', {
        id: currentBot.id,
        botId: currentBot.id,
        version: (existingReviewSettings?.version ?? 0) + 1,
        enabled: nextMemoryReviewEnabled,
        hour: existingReviewSettings?.hour ?? 2,
        minute: existingReviewSettings?.minute ?? 0,
        timezone: existingReviewSettings?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
        sessionIds: existingReviewSettings?.sessionIds ?? [],
        autoAllChatSessions: existingReviewSettings?.autoAllChatSessions ?? true,
        eventDriven: existingReviewSettings?.eventDriven ?? true,
        cadence: nextMemoryReviewCadence,
        useBacklogGate: existingReviewSettings?.useBacklogGate ?? true,
      });
    }
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'bot_settings_update',
      targetId: currentBot.id,
      targetName: saved.name,
      summary: `Updated BOT "${saved.name}" (${Object.keys(patch).join(', ')})`,
      beforeSnapshot,
      afterVersion: saved.version,
    });
    return {
      ok: true,
      section,
      effective: 'next_turn' satisfies SettingsEffectiveTiming,
      applied: patch,
      current: {
        id: saved.id,
        name: saved.name,
        summary: saved.summary ?? null,
        permissionPolicy: saved.permissionPolicy ?? 'workspace_auto',
        allowShell: saved.allowShell !== false,
        autoCompactThreshold: saved.autoCompactThreshold ?? 0.8,
        memoryReviewEnabled: nextMemoryReviewEnabled,
        memoryReviewCadence: nextMemoryReviewCadence,
      },
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  // section === 'bot_model' (Tier 2: always asks for explicit user confirmation)
  const allowedModelKeys = new Set(['selection']);
  for (const key of Object.keys(patch)) {
    if (!allowedModelKeys.has(key)) {
      throw new HostError('INVALID_FIELD', { field: `patch.${key}`, reason: 'bot_model accepts only { selection }.' });
    }
  }
  const validatedSelection = validateModelSelection(patch.selection, bridge?.listModelsRedacted?.());
  if (!trustedAutoApprove) {
    await approve(
      name,
      {
        section: 'bot_model',
        botName: currentBot.name,
        selection: validatedSelection,
      },
      {
        destinationOverride: `BOT Model · ${currentBot.name}`,
        riskLevel: 'medium',
        approvalType: 'settings_action',
      },
    );
  }
  intent();
  const beforeSnapshot: Data = {
    selection: currentBot.selection ?? null,
  };
  const saved = bots().handlers['bots.save']({
    id: currentBot.id,
    expectedVersion: currentBot.version,
    name: currentBot.name,
    role: currentBot.role,
    selection: validatedSelection ?? undefined,
  }) as StoredBot;
  const controlAction = recordControlAction?.({
    runId: run.id,
    botId,
    sessionId,
    kind: 'bot_settings_update',
    targetId: currentBot.id,
    targetName: saved.name,
    summary: validatedSelection
      ? `Updated model for BOT "${saved.name}"`
      : `Reset model for BOT "${saved.name}" to workspace default`,
    settingsPath: 'settings/models',
    beforeSnapshot,
    afterVersion: saved.version,
  });
  const queuedRunCount = store
    .list<Run>('runs')
    .filter(
      (row) =>
        row.status === 'queued' && row.request.executor.kind === 'bot' && row.request.executor.id === currentBot.id,
    ).length;
  return {
    ok: true,
    section: 'bot_model',
    effective: 'next_turn' satisfies SettingsEffectiveTiming,
    deferredUntilTurnEnd: true,
    ...(queuedRunCount > 0 ? { queuedRunCount } : {}),
    settingsPath: 'settings/models',
    applied: { selection: validatedSelection },
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
  };
}
