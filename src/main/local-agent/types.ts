import type { Item } from '../../shared/host';

export type LocalApiScope = 'bots:read' | 'flows:read' | 'runs:write';

export const ALL_LOCAL_API_SCOPES: readonly LocalApiScope[] = ['bots:read', 'flows:read', 'runs:write'];

export interface LocalApiSettings extends Item {
  version: number;
  enabled: boolean;
  updatedAt: number;
}

export interface LocalApiClientRecord extends Item {
  version: number;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  tokenPrefix: string;
  tokenHash: string;
  revoked: boolean;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export interface LocalApiClientPublic {
  id: string;
  version: number;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  tokenPrefix: string;
  createdAt: number;
  lastUsedAt?: number;
}

export interface LocalApiPendingRequestView {
  requestId: string;
  appName: string;
  bundleId?: string;
  scopes: LocalApiScope[];
  createdAt: number;
  expiresAt: number;
}

export interface LocalApiDiscoveryDocument {
  protocol: 1;
  product: 'TideHand';
  port: number;
  baseUrl: string;
  instance: string;
  pid: number;
  startedAt: number;
}
