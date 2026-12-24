import type { AppCatalogEntry, McpAuthKind, McpTransportKind } from '../../../shared/app-catalog';
import type {
  BrowserProfileBinding,
  BrowserProfileColor,
  BrowserProfileSummary,
  BrowserSettingsState,
} from '../../../shared/browser';
import type { ObjectRef } from '../../../shared/host';

export type { BrowserProfileBinding, BrowserProfileColor, BrowserProfileSummary, BrowserSettingsState };

export interface Skill {
  id: string;
  version: number;
  name: string;
  slug?: string;
  description?: string;
  path: string;
  origin?: 'managed' | 'linked' | 'shared_home' | 'workspace' | 'system';
  capabilityId?: string;
  sourceLabel?: string;
  sourceUrl?: string;
  fileCount?: number;
  active?: boolean;
  readonly?: boolean;
  enabled: boolean;
  status: string;
  bindings: ObjectRef[];
  optOuts?: ObjectRef[];
}

export interface ExecutorSkillsPayload {
  globalSkills: Skill[];
  workspaceSkills: Skill[];
  systemSkills?: Skill[];
  workspaceTrusted?: boolean;
  workspacePath?: string;
  workspaceSkillCount?: number;
}

export interface SkillSyncSettings {
  sharedHomeSync: boolean;
  sharedHomeDir: string;
  syncedCount: number;
  trustedWorkspaceSkillRoots?: string[];
}

export interface SkillDetail {
  id: string;
  version: number;
  name: string;
  description?: string;
  path: string;
  origin: 'managed' | 'linked' | 'shared_home' | 'workspace' | 'system';
  sourceLabel?: string;
  sourceUrl?: string;
  enabled: boolean;
  status: string;
  content: string;
  files: string[];
}

export interface ZipSkillPreview {
  slug: string;
  name: string;
  description: string;
  fileNames: string[];
  scriptFiles: string[];
  dependencyHints?: string[];
  totalBytes: number;
  contentPreview: string;
  alreadyExists?: boolean;
  existingSkillName?: string;
}

export interface DiscoveredSkill {
  name: string;
  description?: string;
  path: string;
  source: string;
  alreadyAdded: boolean;
}

export interface McpServer {
  id: string;
  version: number;
  name: string;
  transport: McpTransportKind;
  catalogId?: string;
  accountLabel?: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  secretNames?: string[];
  url?: string;
  accountKey?: string;
  authKind?: McpAuthKind;
  headers?: Record<string, string>;
  secretHeaderNames?: string[];
  oauthClientId?: string;
  oauthStatus?: 'none' | 'pending' | 'signed_in' | 'expired' | 'error';
  oauthExpiresAt?: number;
  oauthLastError?: string;
  enabled: boolean;
  status: string;
  protocol?: string;
  lastErrorDetail?: string;
  optedOutCount?: number;
  serverIdentity?: string;
  disabledTools?: string[];
  totalToolsCount?: number;
  progressiveDiscovery?: 'auto' | 'always' | 'never';
  trustReadOnlyHint?: boolean;
  tools: {
    name: string;
    qualifiedName: string;
    disabled?: boolean;
    schemaDigest?: string;
    riskEscalated?: boolean;
    reviewedSchemaDigest?: string;
    description?: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
  }[];
}

export interface RegistryInputFieldHint {
  name: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string;
}

export interface McpImportPreviewItem {
  key: string;
  name: string;
  source: 'json' | 'claude' | 'claude_desktop' | 'cursor' | 'codex' | 'opencode' | 'gemini' | 'workspace';
  sourcePath?: string;
  transport: McpTransportKind;
  url?: string;
  authKind?: McpAuthKind;
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys: string[];
  secretEnvKeys: string[];
  headerKeys: string[];
  secretHeaderKeys: string[];
  duplicateOf?: { id: string; name: string };
  warnings: string[];
  valid: boolean;
  error?: string;
}

export interface AppCatalogViewEntry extends AppCatalogEntry {
  installedServers: McpServer[];
}

export interface AppCatalogResponse {
  runtimes: Record<'npx' | 'uvx' | 'node', string | null>;
  platform: string;
  entries: AppCatalogViewEntry[];
}

export interface Grant {
  id: string;
  version: number;
  executor: ObjectRef;
  toolName: string;
  resourcePath?: string;
  ruleId?: string;
  purpose?: string;
  access: 'read' | 'write';
  expiresAt?: number;
  revoked?: boolean;
  schemaDigest?: string;
  serverIdentity?: string;
}

export type WebSearchProviderOption = 'auto' | 'tavily' | 'brave' | 'exa' | 'firecrawl' | 'searxng';

export interface WebSearchSettingsState {
  provider: WebSearchProviderOption;
  hasApiKey: boolean;
  baseUrl?: string;
  version: number;
  updatedAt: number;
  detectedSources: string[];
}

export type LocalApiScope = 'bots:read' | 'flows:read' | 'runs:write';

export interface LocalApiClientItem {
  id: string;
  version: number;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  tokenPrefix: string;
  createdAt: number;
  lastUsedAt?: number;
}

export interface LocalApiPendingRequest {
  requestId: string;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  createdAt: number;
  expiresAt: number;
}

export interface LocalApiStatusState {
  enabled: boolean;
  version: number;
  running: boolean;
  port?: number;
  baseUrl?: string;
  discoveryPath: string;
  instance?: string;
  pendingRequests: LocalApiPendingRequest[];
  clients: LocalApiClientItem[];
}

export interface ComputerUseSettingsState {
  id: string;
  version: number;
  enabled: boolean;
  platform: string;
  driver: {
    status: 'not_installed' | 'downloading' | 'installed' | 'starting' | 'running' | 'error';
    repository: string;
    license: string;
    version: string;
    source?: 'override' | 'managed' | 'system';
    binaryPath?: string;
    toolsCount: number;
    downloadReceivedBytes?: number;
    downloadTotalBytes?: number;
    lastError?: string;
  };
  permissions: {
    screenRecording: 'granted' | 'denied' | 'not-determined' | 'unsupported';
    accessibility: 'granted' | 'denied' | 'unsupported';
  };
  activeAutomationCount?: number;
  displayWakeLocked?: boolean;
  tools: { name: string; qualifiedName: string; description?: string; readOnly: boolean }[];
}

export interface ChannelItem {
  id: string;
  version: number;
  platform: 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom' | 'weixin';
  name: string;
  enabled: boolean;
  status: 'idle' | 'connecting' | 'connected' | 'offline' | 'conflict' | 'error';
  errorCode?: string;
  lastDeliveryError?: string;
  defaultBotId?: string;
  ownerUserId?: string;
  ownerDmChatId?: string;
  hasOwnerDm?: boolean;
  allowedUsers: string[];
  groupPolicy: 'mention_only' | 'disabled';
  pushSchedules: boolean;
  pushScheduleApprovals?: boolean;
  pushFollowUps: boolean;
  feishuDomain?: 'feishu' | 'lark';
  weixinBaseUrl?: string;
  weixinQuoteCacheEnabled?: boolean;
  bindingEpoch?: string;
  botIdentity?: { id: string; name?: string; username?: string };
  secretNames?: string[];
}
