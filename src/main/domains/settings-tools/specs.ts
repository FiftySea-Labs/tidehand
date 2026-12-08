import { z } from 'zod';
import type { AppearanceSnapshot } from '../../../shared/appearance';
import type { BrowserSettingsState } from '../../../shared/browser';
import type {
  ControlActionKind,
  ControlActionRecord,
  ControlActionSummaryMeta,
  Data,
  Execution,
  ExecutorPermissionPolicy,
  Item,
  ModelSelection,
  Store,
} from '../../../shared/host';
import {
  EXECUTOR_INSPECTOR_SECTIONS,
  SETTINGS_PLACE_IDS,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ExecutorInspectorSection,
  type SettingsPlaceId,
  type ShortcutOverrides,
} from '../../../shared/settings-places';
import type { CapabilitySnapshot } from '../../capabilities/registry';
import type { Bots } from '../bots';
import type { CapabilityControlDeps } from '../capability-settings-tools';
import { defineBuiltinTool, type BuiltinToolSpec } from '../tool-registry';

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

export const WRITABLE_SETTINGS_SECTIONS = [
  'appearance',
  'language',
  'notifications',
  'shortcuts',
  'desktop_behavior',
  'user_profile',
  'mcp',
  'skills',
] as const;

export type WritableSettingsSection = (typeof WRITABLE_SETTINGS_SECTIONS)[number];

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

export interface ExecuteSettingsToolDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove?: boolean;
  saveUserProfile?: (input: { displayName?: string; text?: string; expectedVersion?: number }) => {
    version: number;
    displayName?: string;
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
    summaryMeta?: ControlActionSummaryMeta;
    settingsPath?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export type StoredBotForSettings = Item & {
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

export type MemoryCandidateRecord = Item & {
  botId: string;
  status: string;
  nonOwnerOrigin?: boolean;
};

export const TIER0_OWNER_UI_SECTIONS: Record<string, SettingsPlaceId> = {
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

export const TIER0_OWNER_UI_TARGETS: Record<string, string> = {
  computer_use: 'local.computerUse',
};

export const appCapabilitiesSchema = z.strictObject({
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

export const updateSchema = z.strictObject({
  section: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe(
      'Settings section to update: appearance, language, notifications, shortcuts, desktop_behavior, user_profile, mcp, or skills (use update_bot for BOT settings/model and bind_skill for per-executor skill bindings).',
    ),
  patch: z
    .record(z.string(), z.unknown())
    .describe('Fields to update within the chosen section. Never include API keys, tokens, or secrets.'),
});

export const resetSchema = z.strictObject({
  section: z
    .enum(['appearance', 'notifications', 'shortcuts'])
    .describe(
      'Settings section to reset to factory defaults (appearance, notifications, or shortcuts). Never deletes user data or memories.',
    ),
});

export const openSettingsLinkSchema = z.strictObject({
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
    'Update safe global TideHand product settings (appearance, language, notifications, shortcuts, desktop behavior, global user profile, MCP server bindings/enablement, or global Skill enablement).',
  guidance:
    'Always inspect allowed values via app_capabilities(scope="control", section=...) first. Use update_bot for BOT profile/model/permissions/compaction/memory-review changes, and bind_skill for per-executor Skill bindings. Tier-1 changes (appearance, language, notifications, shortcuts, global user_profile, unbinding/disabling MCP or Skills) apply directly with one-click Undo in Standard/Trusted mode. Tier-2 changes (desktop_behavior, binding/enabling MCP or Skills) ask for user confirmation. Never pass secrets or move credentialed MCP endpoints.',
  searchAlias:
    'update setting change theme dark light accent font size icon language chinese english notifications shortcuts mcp skill enable disable user profile',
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
