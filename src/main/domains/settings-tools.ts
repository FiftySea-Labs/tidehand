/**
 * Built-in product settings control-plane tools (`domain: 'settings'`, deferred exposure).
 *
 * Compatibility barrel re-exporting specs, guards, and the tool executor from
 * cohesive domain modules under `src/main/domains/settings-tools/`.
 */

export { executeSettingsTool } from './settings-tools/execute';
export { assertNoSecretFields, assertOwnerSettingsWrite, isBotMemoryTainted } from './settings-tools/guards';
export {
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_RESET_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  OPEN_SETTINGS_LINK_SPEC,
  SETTINGS_TOOL_NAMES,
  SETTINGS_TOOL_SPECS,
  SETTINGS_WRITE_BUDGET,
  type DesktopSettingsSnapshotForTools,
  type DiscoverSection,
  type ExecuteSettingsToolDeps,
  type RedactedModelSummary,
  type ResettableSettingsSection,
  type SettingsBridge,
  type SettingsEffectiveTiming,
  type WritableSettingsSection,
} from './settings-tools/specs';
