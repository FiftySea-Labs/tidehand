/**
 * Declarative Scenario Pack contracts shared across Host, Desktop, Mobile, and Remote protocols.
 *
 * A Scenario Pack bundles pure declarative workspace scaffolding (directories, immutableDirs,
 * Frontmatter propertySchemas, Quick Actions, pending_consent automations, seed files,
 * recommended BOT profile, and optional heavyweight plugin recommendations) without executing
 * arbitrary code inside TideHand Core.
 */

import {
  enSharedCatalog,
  normalizeLocale,
  translateForShared,
  type SharedStaticKey,
  type SupportedLocale,
} from '@tidehand/i18n';
import type { FlowMapErrorPolicy, FlowMapSource } from './flow-graph';
import type { Item } from './host-primitives';
import type {
  ProjectAutomationsManifestV1,
  ProjectDailyNoteConfig,
  ProjectDirectoryPropertySchema,
  ProjectDocumentTemplate,
  ProjectQuickAction,
} from './projects';

export const SCENARIO_PACK_SCHEMA_VERSION = 1;

export type ScenarioPackCategory =
  | 'general'
  | 'investing'
  | 'hardware'
  | 'software'
  | 'research'
  | 'content'
  | 'personal';

export interface ScenarioPackRecommendedBot {
  readonly botTemplateId?: string;
  readonly name: string;
  readonly nameKey?: SharedStaticKey;
  readonly role: string;
  readonly roleKey?: SharedStaticKey;
  readonly avatarPresetId?: string;
  readonly allowShell?: boolean;
  readonly allowWebSearch?: boolean;
}

export interface ScenarioPackPluginRecommendation {
  readonly id: string;
  readonly kind: 'viewer' | 'extractor' | 'mcp';
  readonly name: string;
  readonly reason: string;
  readonly optional: boolean;
}

export interface ScenarioPackSeedFile {
  /** Project-relative POSIX path (e.g. `05-Journal/trades.csv`). Never overwrites existing files. */
  readonly relPath: string;
  readonly content: string;
}

export interface ScenarioPackScaffold {
  readonly directories: readonly string[];
  readonly immutableDirs: readonly string[];
  readonly inboxDir?: string;
  readonly assetsDir?: string;
  readonly dailyNote?: ProjectDailyNoteConfig;
  readonly documentTemplates?: readonly ProjectDocumentTemplate[];
  readonly instructionsMarkdown?: string;
  readonly seedFiles?: readonly ScenarioPackSeedFile[];
  readonly memorySeedFiles?: readonly ScenarioPackSeedFile[];
  readonly propertySchemas?: Readonly<Record<string, ProjectDirectoryPropertySchema>>;
  readonly actions: readonly ProjectQuickAction[];
}

export interface ScenarioPackFlowStepBlueprint {
  readonly id: string;
  readonly title?: string;
  readonly kind: 'instruction' | 'condition' | 'approval' | 'tool' | 'map';
  readonly instruction: string;
  readonly required?: boolean;
  readonly conditionExpr?: string;
  readonly onTrueStepId?: string;
  readonly onFalseStepId?: string;
  readonly approvalPrompt?: string;
  readonly answerSpec?: string;
  readonly maxIterations?: number;
  readonly repeatable?: boolean;
  readonly mapSource?: FlowMapSource;
  readonly mapConcurrency?: number;
  readonly mapMaxItems?: number;
  readonly mapErrorPolicy?: FlowMapErrorPolicy;
  readonly mapItemRetries?: number;
  readonly mapOutputKey?: string;
}

export interface ScenarioPackFlowEdgeBlueprint {
  readonly id?: string;
  readonly from: string;
  readonly to: string;
  readonly branch?: 'yes' | 'no';
}

export interface ScenarioPackFlowInputFieldBlueprint {
  readonly name: string;
  readonly type: 'text' | 'textarea' | 'select' | 'number' | 'boolean';
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly options?: readonly string[];
  readonly defaultValue?: string | number | boolean;
}

export interface ScenarioPackFlowBlueprint {
  /** Stable idempotent key (stored as `packFlowKey` / `automationKey` on materialized project Flows). */
  readonly key: string;
  readonly name: string;
  readonly nameKey?: SharedStaticKey;
  readonly description?: string;
  readonly descriptionKey?: SharedStaticKey;
  readonly goal: string;
  readonly output?: string;
  readonly completion?: string;
  readonly outputMode?: 'markdown' | 'json' | 'table';
  readonly executionMode?: 'single_turn' | 'dag';
  readonly inputFields?: readonly ScenarioPackFlowInputFieldBlueprint[];
  readonly steps: readonly ScenarioPackFlowStepBlueprint[];
  readonly edges?: readonly ScenarioPackFlowEdgeBlueprint[];
}

export interface ScenarioPackFocusMode {
  readonly id: string;
  readonly label: string;
  readonly labelKey?: SharedStaticKey;
  readonly description: string;
  readonly descriptionKey?: SharedStaticKey;
  readonly isDefault?: boolean;
  /** When true, projects created with this focus mode default to `privacyIsolated: true`. */
  readonly privacyIsolated?: boolean;
  readonly overlayScaffold: Partial<ScenarioPackScaffold>;
  readonly overlayAutomations?: ProjectAutomationsManifestV1;
  readonly overlayFlows?: readonly ScenarioPackFlowBlueprint[];
  readonly botRoleAddendum?: string;
}

export interface ScenarioPackManifestV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: number;
  readonly category: ScenarioPackCategory;
  readonly name: string;
  readonly nameKey?: SharedStaticKey;
  readonly description: string;
  readonly descriptionKey?: SharedStaticKey;
  readonly icon: string;
  readonly color: string;
  readonly scaffold: ScenarioPackScaffold;
  readonly focusModes?: readonly ScenarioPackFocusMode[];
  readonly automations?: ProjectAutomationsManifestV1;
  readonly flows?: readonly ScenarioPackFlowBlueprint[];
  readonly recommendedBot?: ScenarioPackRecommendedBot;
  readonly recommendedPlugins?: readonly ScenarioPackPluginRecommendation[];
  readonly requiresLanGuidance?: boolean;
  readonly source?: 'builtin' | 'installed';
}

export interface ScenarioPackFocusModeSummary {
  id: string;
  label: string;
  labelKey?: SharedStaticKey;
  description: string;
  descriptionKey?: SharedStaticKey;
  isDefault?: boolean;
  privacyIsolated?: boolean;
  botRoleAddendum?: string;
  extraDirectoriesCount?: number;
  extraImmutableDirsCount?: number;
  extraActionsCount?: number;
  extraAutomationsCount?: number;
  extraFlowsCount?: number;
}

/**
 * Compact wire summary returned by `projects.templates.list`.
 * Strictly backward compatible with legacy `ProjectTemplateSummary` consumers.
 */
export interface ScenarioPackSummary {
  id: string;
  version: number;
  category: ScenarioPackCategory;
  name: string;
  nameKey?: SharedStaticKey;
  description: string;
  descriptionKey?: SharedStaticKey;
  icon: string;
  color: string;
  directories: string[];
  defaultImmutableDirs: string[];
  defaultInboxDir?: string;
  actions: ProjectQuickAction[];
  focusModes?: ScenarioPackFocusModeSummary[];
  automationsCount: number;
  flowsCount?: number;
  recommendedBot?: ScenarioPackRecommendedBot;
  recommendedPlugins: ScenarioPackPluginRecommendation[];
  requiresLanGuidance?: boolean;
  source: 'builtin' | 'installed';
}

/**
 * Privacy-sanitized shareable pack exported from an existing Project.
 * Never includes business documents, chat transcripts, local absolute paths, or credentials.
 */
export interface ScenarioPackExportBundleV1 {
  schemaVersion: 1;
  exportedAt: number;
  sourceTemplateId?: string;
  pack: Omit<ScenarioPackManifestV1, 'source'>;
}

export interface InstalledScenarioPackRecord extends Item {
  id: string;
  pack: ScenarioPackManifestV1;
  importedAt: number;
  updatedAt: number;
}

/**
 * Resolves a built-in Scenario Pack's i18n key through `@tidehand/i18n` when present,
 * falling back cleanly to the plain manifest string for user-imported / community packs.
 */
export function resolveScenarioPackLabel(
  locale: SupportedLocale | string,
  key: string | undefined,
  fallback: string,
): string {
  if (key && Object.hasOwn(enSharedCatalog, key)) {
    return translateForShared(normalizeLocale(locale))(key as SharedStaticKey);
  }
  return fallback;
}
