import type { ModelPrice, RouteQuota, RouteStrategy, RouteWindow } from '../../../shared/model-routing';
import type { ModelProtocol } from '../../../shared/provider-presets';
import type { ModelSelection } from '../../../shared/host';
import type { ConnectionAuthMode, ModelRuntimeKind } from '../../../shared/runtime-descriptors';

export interface PluginCapabilitiesView {
  tools?: boolean;
  permissionGate?: boolean;
  sameTurnSteer?: boolean;
  efforts?: boolean;
  models?: boolean;
  streamingMode?: 'token' | 'step-committed';
}

export interface ModelConnection {
  id: string;
  version: number;
  name: string;
  kind: ModelRuntimeKind;
  executionHarness?: 'pi' | 'claude' | 'codex';
  baseUrl?: string;
  protocol?: ModelProtocol;
  executable?: string;
  executableArgs?: string[];
  authMode?: ConnectionAuthMode;
  poolMode?: 'pooled' | 'standalone';
  acceptTasks?: boolean;
  accountLabel?: string;
  subscription?: boolean;
  pluginEngineId?: string;
  pluginCapabilities?: PluginCapabilitiesView;
  presetId?: string;
  customEnvKeys?: string[];
  enabled: boolean;
  identityEpoch: number;
  hasCredential: boolean;
  disconnected?: boolean;
  removed?: boolean;
  concurrency?: number;
  allowCredits?: boolean;
  providerKey?: string;
  quota?: RouteQuota;
  quotaStale?: boolean;
  reportsQuota?: boolean;
  configStatus?: string;
  catalogStatus?: string;
  authStatus?: string;
}

export interface ModelChoice {
  id: string;
  modelId?: string;
  connectionId: string;
  name: string;
  modelKey: string;
  available?: boolean;
  verified?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  defaultEffort?: string;
  contextWindow?: number;
  maxOutput?: number;
  images?: boolean;
  overrides?: { name?: string; images?: boolean; contextWindow?: number; maxOutput?: number };
  tools?: boolean;
  efforts?: string[];
  fast?: boolean;
  price?: ModelPrice;
  supplierLabel?: string;
  opaqueRoute?: boolean;
  streamingMode?: 'token' | 'step-committed';
}

export interface ModelRoute {
  id: string;
  version: number;
  name: string;
  kind: 'modelRoute' | 'providerRoute';
  strategy: RouteStrategy | 'ordered' | 'auto';
  automatic?: boolean;
  accountPool?: boolean;
  removed?: boolean;
  preferImages?: boolean;
  windows?: RouteWindow[];
  effort?: string;
  reservePercent?: number;
  autoFallback: boolean;
  enabled: boolean;
  candidates: { connectionId: string; modelId?: string; enabled?: boolean; weight?: number; effort?: string }[];
}

export interface PickerPrefs {
  favorites: ModelSelection[];
  recent: ModelSelection[];
}

export interface ModelDirectory {
  connections: ModelConnection[];
  /** True when the remote host intentionally scrubbed owner connections under non-owner ACL. */
  connectionsScrubbed?: boolean;
  models: ModelChoice[];
  routes: ModelRoute[];
  selection?: ModelSelection;
  botSelection?: ModelSelection;
  botInheritsFlow?: boolean;
  pickerPrefs?: PickerPrefs;
  runtimes?: unknown[];
  roleDefaults?: { version: number; subagent?: ModelSelection | null; auxiliary?: Array<ModelSelection | null> };
  routingCapabilities?: { remoteDevices: boolean; images: boolean };
}
