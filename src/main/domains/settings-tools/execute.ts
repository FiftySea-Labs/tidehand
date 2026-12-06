import type { ControlActionKind, ControlActionRecord, Data, Execution, Store } from '../../../shared/host';
import type { CapabilitySnapshot } from '../../capabilities/registry';
import type { Bots } from '../bots';
import type { CapabilityControlDeps } from '../capability-settings-tools';
import { executeAppCapabilities, executeOpenSettingsLink } from './capabilities-and-links';
import { executeAppSettingsReset, executeAppSettingsUpdate } from './mutations';
import { APP_CAPABILITIES_SPEC, APP_SETTINGS_RESET_SPEC, OPEN_SETTINGS_LINK_SPEC, type SettingsBridge } from './specs';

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
    settingsPath?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export async function executeSettingsTool(deps: ExecuteSettingsToolDeps): Promise<Data> {
  if (deps.name === APP_CAPABILITIES_SPEC.name) {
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
