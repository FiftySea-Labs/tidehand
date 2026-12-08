import type { Data } from '../../../shared/host';
import { assertOwnerControlScope, executeAppCapabilities, executeOpenSettingsLink } from './capabilities-and-links';
import { executeAppSettingsReset, executeAppSettingsUpdate } from './mutations';
import {
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_RESET_SPEC,
  OPEN_SETTINGS_LINK_SPEC,
  type ExecuteSettingsToolDeps,
} from './specs';

export type { ExecuteSettingsToolDeps };

export async function executeSettingsTool(deps: ExecuteSettingsToolDeps): Promise<Data> {
  if (deps.name === APP_CAPABILITIES_SPEC.name) {
    const rawScope = deps.input?.scope;
    const rawSection = deps.input?.section;
    if (rawScope === 'control' || (rawScope === undefined && typeof rawSection === 'string' && rawSection.trim())) {
      assertOwnerControlScope(deps.execution.run, deps.nonOwnerRun);
    }
    return executeAppCapabilities(deps);
  }
  if (deps.name === OPEN_SETTINGS_LINK_SPEC.name) {
    return executeOpenSettingsLink(deps);
  }
  if (deps.name === APP_SETTINGS_RESET_SPEC.name) {
    return executeAppSettingsReset(deps);
  }
  return executeAppSettingsUpdate(deps);
}
