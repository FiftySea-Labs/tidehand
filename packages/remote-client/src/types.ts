import type { DeviceCert, EffectiveAclView } from '@tidehand/remote-protocol';

export type ClientPlatform = 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
export type ClientKind = 'mobile' | 'desktop';

/**
 * Persisted credential for one paired TideHand host computer (shared by mobile & desktop clients).
 */
export interface PairedHostCredential {
  hostId: string;
  hostName: string;
  hostPubKey: string;
  relayUrl: string;
  lanHint?: string;
  /** Optional owner-scoped virtual LAN / overlay direct endpoints (Tailscale, WireGuard, custom wss://). */
  overlayHints?: string[];
  deviceId: string;
  deviceSeedB64u: string;
  cert: DeviceCert;
  relayToken?: string;
  pairedAt: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RemoteAttentionSummary {
  id: string;
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  delegatedToOwner?: boolean;
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
}

export interface ReconcileSummary {
  hostSummary: Record<string, unknown> | null;
  pendingAttentions: RemoteAttentionSummary[];
  acl?: EffectiveAclView;
}
