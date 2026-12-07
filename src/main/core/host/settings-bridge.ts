import type { Data, Models } from '../../../shared/host';
import type { AppearanceService } from '../../appearance';
import type { RedactedModelSummary, SettingsBridge } from '../../domains/settings-tools';
import type { createCoreSettings } from '../settings';

export interface HostSettingsBridgeDeps {
  appearance?: AppearanceService;
  settings: ReturnType<typeof createCoreSettings>;
  models: Models;
}

export function createHostSettingsBridge({ appearance, settings, models }: HostSettingsBridgeDeps): SettingsBridge {
  return {
    ...(appearance
      ? {
          getAppearance: () => appearance.getSnapshot(),
          updateAppearance: (patch) =>
            appearance.handlers['appearance.update']({ patch }) as ReturnType<AppearanceService['getSnapshot']>,
          resetAppearance: () =>
            appearance.handlers['appearance.reset']({}) as ReturnType<AppearanceService['getSnapshot']>,
        }
      : {}),
    getDesktopSettings: () => settings.snapshot(),
    setLanguage: (language, expectedVersion) => settings.applyLanguage(language, expectedVersion),
    updateNotifications: (patch, expectedVersion) => settings.updateNotifications(patch, expectedVersion),
    updateShortcuts: (shortcuts, merge, expectedVersion) => settings.updateShortcuts(shortcuts, merge, expectedVersion),
    updateBehavior: (patch, expectedVersion) => settings.updateBehavior(patch, expectedVersion),
    resetDesktopSection: (section, expectedVersion) => settings.resetSection(section, expectedVersion),
    listModelsRedacted: (): RedactedModelSummary => {
      const raw = (models.handlers['models.list']?.({}) ?? {}) as Data;
      const connections = Array.isArray(raw.connections)
        ? (raw.connections as Data[]).map((conn) => ({
            id: String(conn.id ?? ''),
            name: String(conn.name ?? ''),
            provider: String(conn.provider ?? ''),
            ...(typeof conn.harness === 'string' ? { harness: conn.harness } : {}),
            enabled: conn.enabled !== false,
            models: Array.isArray(conn.models)
              ? (conn.models as Data[]).slice(0, 50).map((m) => ({
                  id: String(m.id ?? ''),
                  ...(typeof m.name === 'string' ? { name: m.name } : {}),
                }))
              : [],
          }))
        : [];
      const routes = Array.isArray(raw.routes)
        ? (raw.routes as Data[]).map((route) => ({
            id: String(route.id ?? ''),
            name: String(route.name ?? ''),
            kind: String(route.kind ?? 'modelRoute'),
          }))
        : [];
      const defaultSelection =
        raw.defaultSelection && typeof raw.defaultSelection === 'object'
          ? (raw.defaultSelection as RedactedModelSummary['defaultSelection'])
          : undefined;
      return { connections, routes, ...(defaultSelection ? { defaultSelection } : {}) };
    },
  };
}
