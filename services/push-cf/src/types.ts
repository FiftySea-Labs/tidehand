import type { ApnsEnvironment, PushDispatchOutcome, SealedPushEnvelope } from '@tidehand/remote-protocol';

export interface Env {
  PUSH_ENV?: string;
  /** iOS main app bundle identifier used as `apns-topic`. */
  APNS_TOPIC?: string;
  /** Default APNs environment when callers omit `apnsEnvironment`. */
  APNS_DEFAULT_ENV?: ApnsEnvironment;
  /** Apple APNs .p8 PKCS#8 private key PEM (Wrangler secret, never committed). */
  APNS_KEY_P8?: string;
  /** 10-character Apple APNs Key ID (Wrangler secret). */
  APNS_KEY_ID?: string;
  /** 10-character Apple Developer Team ID (Wrangler secret). */
  APNS_TEAM_ID?: string;
  /** Optional APNs origin override used only by automated tests. */
  APNS_ORIGIN_OVERRIDE?: string;
  /** Optional Google Firebase service account JSON for Android FCM HTTP v1 (Wrangler secret). */
  FCM_SERVICE_ACCOUNT_JSON?: string;
  /** Optional shared bearer token required when invoked over public custom domains. */
  PUSH_GATEWAY_AUTH_TOKEN?: string;
  /** Feature/circuit-breaker toggle for Ed25519-signed self-hosted blind push dispatch (default enabled). */
  BLIND_PUSH_ENABLED?: string;
  /** Native Workers rate limiters guarding `/v1/push/blind-dispatch` and public `/v1/push/dispatch`. */
  RL_BLIND_IP?: RateLimit;
  RL_BLIND_HOST?: RateLimit;
  RL_BLIND_TOKEN?: RateLimit;
  RL_DISPATCH_IP?: RateLimit;
  /** Optional Cloudflare Workers Analytics Engine dataset shared with `telemetry-cf`. */
  TIDEHAND_METRICS?: AnalyticsEngineDataset;
}

export interface SealedPushDispatchRequest {
  hostId?: string;
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken: string;
  collapseId: string;
  sealedPayload: SealedPushEnvelope;
  apnsEnvironment?: ApnsEnvironment;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PushDeliveryResult {
  outcome: PushDispatchOutcome;
  statusCode?: number;
  reason?: string;
}
