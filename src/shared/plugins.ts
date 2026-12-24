import type { Item } from './host-primitives';

export type PluginKind = 'viewer' | 'extractor';
export type ViewerCspProfile = 'offline_strict' | 'offline_wasm';
export type ViewerMobileSupport = 'webview' | 'host_snapshot' | 'desktop_only';

export interface ViewerPluginManifestV1 {
  schemaVersion: 1;
  id: string;
  version: string;
  kind: 'viewer';
  name: string;
  description: string;
  extensions: string[];
  maxFileBytes: number;
  entry: string;
  cspProfile: ViewerCspProfile;
  mobileSupport: ViewerMobileSupport;
  packageSha256: string;
}

export interface InstalledPluginRecord extends Item {
  id: string;
  kind: PluginKind;
  pluginVersion: string;
  name: string;
  description: string;
  extensions: string[];
  maxFileBytes?: number;
  entry?: string;
  cspProfile?: ViewerCspProfile;
  mobileSupport?: ViewerMobileSupport;
  packageSha256: string;
  installDir: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
}

export interface PluginReceiptRecord {
  schemaVersion: 1;
  pluginId: string;
  kind: PluginKind;
  version: string;
  packageSha256: string;
  approvedAt: number;
}

export interface PluginCatalogItem {
  id: string;
  kind: PluginKind;
  version: string;
  name: string;
  description: string;
  extensions: string[];
  estimatedBytes: number;
  cspProfile?: ViewerCspProfile;
  mobileSupport?: ViewerMobileSupport;
  installed: boolean;
  enabled: boolean;
}

export interface ProjectReadinessSummary {
  projectId: string;
  templateId?: string;
  pendingAutomationsCount: number;
  missingRecommendedPlugins: Array<{
    id: string;
    kind: 'viewer' | 'extractor' | 'mcp';
    name: string;
    reason: string;
    installablePluginId?: string;
  }>;
  needsLanGuidance: boolean;
  trustedLanCount: number;
  hasPendingItems: boolean;
}
