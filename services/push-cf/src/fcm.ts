import { importRs256PrivateKey, signRs256Jwt } from './jwt';
import type { Env, FetchLike, PushDeliveryResult, SealedPushDispatchRequest } from './types';

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const ASSERTION_LIFETIME_SEC = 60 * 60;
const TOKEN_REFRESH_MARGIN_SEC = 5 * 60;
const REQUEST_TIMEOUT_MS = 5_000;
const GONE_ERROR_CODES = new Set(['UNREGISTERED', 'SENDER_ID_MISMATCH']);

export interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  privateKeyId: string | null;
}

export function readFcmConfig(env: Env): FcmConfig | null {
  const raw = env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.type !== 'service_account') return null;
    const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
    const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
    const privateKeyPem = typeof parsed.private_key === 'string' ? parsed.private_key : '';
    const privateKeyId = typeof parsed.private_key_id === 'string' && parsed.private_key_id.trim()
      ? parsed.private_key_id.trim()
      : null;
    if (!projectId || !clientEmail || !privateKeyPem.includes('PRIVATE KEY')) return null;
    return { projectId, clientEmail, privateKeyPem, privateKeyId };
  } catch {
    return null;
  }
}

/**
 * Builds a pure `data`-only FCM HTTP v1 message (zero `notification` plaintext)
 * so Android `TideHandMessagingService` decrypts `sealedPayload` locally.
 */
export function buildFcmSealedMessage(req: SealedPushDispatchRequest): Record<string, unknown> {
  return {
    message: {
      token: req.pushToken.trim(),
      data: {
        sealedPayload: JSON.stringify(req.sealedPayload),
        collapseId: req.collapseId,
        ...(req.hostId ? { hostId: req.hostId } : {}),
      },
      android: {
        priority: 'HIGH',
        collapse_key: req.collapseId.slice(0, 64),
        ttl: '86400s',
      },
    },
  };
}

export class FcmClient {
  private readonly config: FcmConfig;
  private readonly fetchImpl: FetchLike;
  private readonly nowMs: () => number;
  private cachedKey: CryptoKey | null = null;
  private cachedToken: { accessToken: string; expiresAtSec: number } | null = null;

  constructor(config: FcmConfig, fetchImpl: FetchLike = fetch, nowMs: () => number = Date.now) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.nowMs = nowMs;
  }

  private async getAccessToken(): Promise<string> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (this.cachedToken && nowSec < this.cachedToken.expiresAtSec - TOKEN_REFRESH_MARGIN_SEC) {
      return this.cachedToken.accessToken;
    }
    this.cachedKey ??= await importRs256PrivateKey(this.config.privateKeyPem);
    const assertion = await signRs256Jwt({
      key: this.cachedKey,
      keyId: this.config.privateKeyId,
      payload: {
        iss: this.config.clientEmail,
        scope: FCM_MESSAGING_SCOPE,
        aud: GOOGLE_OAUTH_TOKEN_URL,
        iat: nowSec,
        exp: nowSec + ASSERTION_LIFETIME_SEC,
      },
    });
    const res = await this.fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`FCM OAuth2 token exchange failed (${res.status})`);
    }
    const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof json.access_token !== 'string' || !json.access_token) {
      throw new Error('FCM OAuth2 response missing access_token');
    }
    const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
    this.cachedToken = {
      accessToken: json.access_token,
      expiresAtSec: nowSec + Math.floor(expiresIn),
    };
    return json.access_token;
  }

  async send(req: SealedPushDispatchRequest): Promise<PushDeliveryResult> {
    let accessToken: string;
    try {
      accessToken = await this.getAccessToken();
    } catch {
      return { outcome: 'unavailable', reason: 'OAuthTokenError' };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.config.projectId)}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(buildFcmSealedMessage(req)),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      return { outcome: 'unavailable', reason: 'NetworkError' };
    }

    if (response.ok) return { outcome: 'sent', statusCode: response.status };
    if (response.status === 401) {
      this.cachedToken = null;
      return { outcome: 'unavailable', statusCode: 401 };
    }
    if (response.status === 429 || response.status >= 500) {
      return { outcome: 'unavailable', statusCode: response.status };
    }

    let isGone = response.status === 404;
    let reason: string | undefined;
    try {
      const json = (await response.json()) as {
        error?: { details?: Array<{ errorCode?: string }> };
      };
      for (const detail of json.error?.details ?? []) {
        if (detail.errorCode && GONE_ERROR_CODES.has(detail.errorCode)) {
          isGone = true;
          reason = detail.errorCode;
          break;
        }
      }
    } catch {
      // Ignore parse failures.
    }
    return { outcome: isGone ? 'gone' : 'rejected', statusCode: response.status, reason };
  }
}

let sharedFcm: { fingerprint: string; client: FcmClient } | null = null;

export function getSharedFcmClient(config: FcmConfig, fetchImpl: FetchLike = fetch): FcmClient {
  const fingerprint = `${config.projectId}:${config.clientEmail}:${config.privateKeyId ?? ''}`;
  if (sharedFcm && sharedFcm.fingerprint === fingerprint && fetchImpl === fetch) {
    return sharedFcm.client;
  }
  const client = new FcmClient(config, fetchImpl);
  if (fetchImpl === fetch) {
    sharedFcm = { fingerprint, client };
  }
  return client;
}
