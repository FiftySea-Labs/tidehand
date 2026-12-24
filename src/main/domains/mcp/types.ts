import type { McpAuthKind, McpTransportKind } from '../../../shared/app-catalog';
import type { Data, Item, ToolDefinition } from '../../../shared/host';
import type { McpToolDriftReason, McpToolDriftSummary, McpToolReviewedSnapshot } from '../mcp-schema';
import type { DnsLookupFn } from '../net-guard';
import type { SecretRedactionRegistry } from '../vault-redaction-registry';

export type { McpToolDriftReason, McpToolDriftSummary };

export type McpToolEntry = ToolDefinition & {
  qualifiedName: string;
  schemaDigest: string;
  outputSchema?: Data;
  uiResourceUri?: string;
  riskEscalated?: boolean;
  driftReasons?: McpToolDriftReason[];
  reviewedSchemaDigest?: string;
  lastReviewedSnapshot?: McpToolReviewedSnapshot;
};

export type McpProgressiveDiscoveryMode = 'auto' | 'always' | 'never';

export type McpServerRecord = Item & {
  version: number;
  name: string;
  transport: McpTransportKind;
  catalogId?: string;
  accountLabel?: string;
  // Stdio transport fields
  command: string;
  commandFingerprint: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  secretNames: string[];
  // HTTP transport fields
  url?: string;
  accountKey?: string;
  authKind?: McpAuthKind;
  headers?: Record<string, string>;
  secretHeaderNames?: string[];
  oauthClientId?: string;
  oauthStatus?: 'none' | 'pending' | 'signed_in' | 'expired' | 'error';
  oauthExpiresAt?: number;
  oauthLastError?: string;
  oauthRef?: string;
  mcpAuthRequired?: {
    serverId: string;
    serverName: string;
    code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
    detectedAt: number;
    runId?: string;
  };
  // Shared metadata
  enabled: boolean;
  status: string;
  lastErrorDetail?: string;
  tools: McpToolEntry[];
  disabledTools?: string[];
  progressiveDiscovery?: McpProgressiveDiscoveryMode;
  trustReadOnlyHint?: boolean;
  protocol?: string;
  updatedAt: number;
  environmentIdentity: string;
  secretRef?: string;
};

export type DomainSecrets = {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
};

export interface CreateMcpOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  oauthCallbackPort?: number;
  stdioIdleMs?: number;
  httpIdleMs?: number;
  httpDiscoverCacheMs?: number;
  redactionRegistry?: SecretRedactionRegistry;
}
