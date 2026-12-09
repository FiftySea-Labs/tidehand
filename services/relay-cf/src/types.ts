export interface Env {
  RELAY_HUB: DurableObjectNamespace;
  PAIR_CODE_INDEX?: DurableObjectNamespace;
  RL_REGISTER?: RateLimit;
  RL_PAIR_SUBMIT?: RateLimit;
  RL_PAIR_SHORT_RESOLVE?: RateLimit;
  RL_PAIR_POLL?: RateLimit;
  RL_WS_CONNECT?: RateLimit;
  RL_HOST_CONTROL?: RateLimit;
  RL_PUSH_DISPATCH?: RateLimit;
  RL_WEBHOOK_IP?: RateLimit;
  RL_WEBHOOK_HOST?: RateLimit;
  RL_WEBHOOK_TOKEN?: RateLimit;
  /** Optional Service Binding to the stateless M14 APNs/FCM sealed push Worker. */
  PUSH_GATEWAY?: Fetcher;
  /** Optional Cloudflare Workers Analytics Engine dataset shared with `telemetry-cf`. */
  TIDEHAND_METRICS?: AnalyticsEngineDataset;
  RELAY_ENV?: string;
  MAX_CONNECTIONS_PER_HOST?: string;
  REQUIRE_REGISTER_SIGNATURE?: string;
  RELAY_MAINTENANCE_MODE?: string;
  WEBHOOK_INGRESS_ENABLED?: string;
  WEBHOOK_DAILY_QUOTA?: string;
  WEBHOOK_MAX_ENDPOINTS?: string;
  WEBHOOK_MAX_BODY_BYTES?: string;
  WEBHOOK_SYNC_TIMEOUT_MS?: string;
}

/**
 * Per-socket metadata persisted via `ws.serializeAttachment()` so state
 * survives Durable Object hibernation eviction without external storage reads.
 */
export interface RelaySocketAttachment {
  v: 1;
  peerId: string;
  hostId: string;
  role: 'host' | 'device';
  connId: string;
  connectedAt: number;
  replaced?: boolean;
}

export class RelayHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message ?? code);
    this.name = 'RelayHttpError';
  }
}

export const INTERNAL_HOST_ID_HEADER = 'x-tidehand-internal-host-id';
export const POLL_TOKEN_HEADER = 'x-tidehand-poll-token';
export const MAX_HTTP_BODY_BYTES = 64 * 1024;
