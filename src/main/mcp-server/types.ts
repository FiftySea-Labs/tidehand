import type { Item } from '../../shared/host';

export const ALL_OUTBOUND_MCP_SCOPES = [
  'bots:read',
  'bots:ask',
  'memory:read',
  'projects:read',
  'flows:read',
  'flows:run',
] as const;

export type OutboundMcpScope = (typeof ALL_OUTBOUND_MCP_SCOPES)[number];

export interface OutboundMcpSettings extends Item {
  enabled: boolean;
  preferredPort: number;
  version: number;
  updatedAt: number;
}

export interface OutboundMcpGrantRecord extends Item {
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  scopes: OutboundMcpScope[];
  allBots: boolean;
  botIds: string[];
  allProjects: boolean;
  projectIds: string[];
  projectExcludedSubdirs: Record<string, string[]>;
  allFlows: boolean;
  flowIds: string[];
  maxConcurrentRuns: number;
  rateLimitPerMinute: number;
  dailyTokenLimit?: number;
  monthlyUsdCap?: number;
  /** Epoch ms expiration, or null for valid until revoked. */
  expiresAt: number | null;
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export type OutboundMcpGrantPublic = Omit<OutboundMcpGrantRecord, 'tokenHash'>;

export interface OutboundMcpDiscoveryDocument {
  version: 1;
  pid: number;
  url: string;
  port: number;
  startedAt: number;
}

export interface OutboundMcpStateView {
  enabled: boolean;
  running: boolean;
  port?: number;
  url?: string;
  preferredPort: number;
  discoveryPath: string;
  shimPath: string;
  version: number;
  grants: OutboundMcpGrantPublic[];
}
