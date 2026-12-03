import type { ApnsEnvironment } from '@tidehand/remote-protocol';
import { importEs256PrivateKey, sha256Hex, signEs256Jwt } from './jwt';
import type { Env, FetchLike, PushDeliveryResult, SealedPushDispatchRequest } from './types';

const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
const APNS_TOKEN_REUSE_SECONDS = 50 * 60; // Apple enforces <= 60 min rotation.
const APNS_EXPIRATION_SECONDS = 24 * 60 * 60;
const APNS_REQUEST_TIMEOUT_MS = 5_000;
const APNS_MAX_COLLAPSE_ID_BYTES = 64;

const APNS_TOKEN_HEX_RE = /^(?:[0-9a-fA-F]{2}){16,256}$/;
const GONE_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'ExpiredToken', 'Unregistered']);

export interface ApnsConfig {
  privateKeyPem: string;
  keyId: string;
  teamId: string;
  topic: string;
  defaultEnvironment: ApnsEnvironment;
  originOverride?: string;
}

export function readApnsConfig(env: Env): ApnsConfig | null {
  const privateKeyPem = env.APNS_KEY_P8?.trim() ?? '';
  const keyId = env.APNS_KEY_ID?.trim() ?? '';
  const teamId = env.APNS_TEAM_ID?.trim() ?? '';
  const topic = env.APNS_TOPIC?.trim() || 'com.fiftysea.tidehand.mobile';
  if (!privateKeyPem || !keyId || !teamId || !topic) return null;
  const defaultEnvironment: ApnsEnvironment = env.APNS_DEFAULT_ENV === 'development' ? 'development' : 'production';
  return {
    privateKeyPem,
    keyId,
    teamId,
    topic,
    defaultEnvironment,
    originOverride: env.APNS_ORIGIN_OVERRIDE?.trim() || undefined,
  };
}

/**
 * Normalizes `apns-collapse-id` to satisfy Apple's strict 64-byte header limit.
 * Longer collapse IDs are deterministically hashed to 64 lowercase hex chars.
 */
export async function normalizeApnsCollapseId(collapseId: string): Promise<string> {
  const bytes = new TextEncoder().encode(collapseId);
  if (bytes.byteLength <= APNS_MAX_COLLAPSE_ID_BYTES) return collapseId;
  return sha256Hex(collapseId);
}

/**
 * Builds the zero-plaintext APNs alert payload delivered to iOS.
 * `mutable-content: 1` invokes `TideHandNotificationService` on-device to decrypt
 * `sealedPayload` via shared App Group Keychain before rendering.
 */
export function buildApnsSealedBody(req: SealedPushDispatchRequest): Record<string, unknown> {
  return {
    aps: {
      'mutable-content': 1,
      alert: {
        title: 'TideHand',
        body: 'New notification',
      },
      sound: 'default',
    },
    sealedPayload: req.sealedPayload,
    ...(req.hostId ? { hostId: req.hostId } : {}),
  };
}

export class ApnsClient {
  private readonly config: ApnsConfig;
  private readonly fetchImpl: FetchLike;
  private readonly nowMs: () => number;
  private cachedKey: CryptoKey | null = null;
  private cachedJwt: { token: string; issuedAtSec: number } | null = null;

  constructor(config: ApnsConfig, fetchImpl?: FetchLike, nowMs: () => number = Date.now) {
    this.config = config;
    // Wrap native `fetch` so `workerd` never receives the `ApnsClient` instance as `this` (avoids Illegal invocation).
    this.fetchImpl = fetchImpl
      ? (input, init) => fetchImpl(input, init)
      : (input, init) => globalThis.fetch(input, init);
    this.nowMs = nowMs;
  }

  private async getProviderJwt(): Promise<string> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (this.cachedJwt && nowSec - this.cachedJwt.issuedAtSec < APNS_TOKEN_REUSE_SECONDS) {
      return this.cachedJwt.token;
    }
    this.cachedKey ??= await importEs256PrivateKey(this.config.privateKeyPem);
    const token = await signEs256Jwt({
      key: this.cachedKey,
      keyId: this.config.keyId,
      teamId: this.config.teamId,
      issuedAtSec: nowSec,
    });
    this.cachedJwt = { token, issuedAtSec: nowSec };
    return token;
  }

  async send(req: SealedPushDispatchRequest): Promise<PushDeliveryResult> {
    const pushToken = req.pushToken.trim().toLowerCase();
    if (!APNS_TOKEN_HEX_RE.test(pushToken)) {
      return { outcome: 'rejected', reason: 'InvalidDeviceTokenFormat' };
    }

    const targetEnv: ApnsEnvironment = req.apnsEnvironment ?? this.config.defaultEnvironment;
    const isSandbox = targetEnv === 'development';
    const url = this.config.originOverride
      ? `${this.config.originOverride.replace(/\/+$/, '')}/${isSandbox ? 'sandbox' : 'production'}/3/device/${pushToken}`
      : `${isSandbox ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN}/3/device/${pushToken}`;

    let jwt: string;
    try {
      jwt = await this.getProviderJwt();
    } catch (err) {
      console.warn('[push-cf] APNs provider JWT signing failed', {
        platform: 'ios',
        env: targetEnv,
        reason: 'ProviderJwtSignFailed',
        error: err instanceof Error ? err.name : 'UnknownError',
      });
      return { outcome: 'unavailable', reason: 'ProviderJwtSignFailed' };
    }

    const nowSec = Math.floor(this.nowMs() / 1000);
    const collapseId = await normalizeApnsCollapseId(req.collapseId);
    const body = JSON.stringify(buildApnsSealedBody(req));

    let response: Response;
    try {
      const doFetch = this.fetchImpl;
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          authorization: `bearer ${jwt}`,
          'content-type': 'application/json',
          'apns-push-type': 'alert',
          'apns-topic': this.config.topic,
          'apns-priority': '10',
          'apns-collapse-id': collapseId,
          'apns-expiration': String(nowSec + APNS_EXPIRATION_SECONDS),
        },
        body,
        signal: AbortSignal.timeout(APNS_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      console.warn('[push-cf] APNs request failed', {
        platform: 'ios',
        env: targetEnv,
        reason: 'NetworkError',
        error: err instanceof Error ? err.name : 'UnknownError',
      });
      return { outcome: 'unavailable', reason: 'NetworkError' };
    }

    if (response.ok) {
      return { outcome: 'sent', statusCode: response.status };
    }
    if (response.status === 410) {
      return { outcome: 'gone', statusCode: 410, reason: 'Unregistered' };
    }
    if (response.status === 429 || response.status >= 500) {
      console.warn('[push-cf] APNs upstream unavailable', {
        platform: 'ios',
        env: targetEnv,
        statusCode: response.status,
      });
      return { outcome: 'unavailable', statusCode: response.status };
    }

    let reason = '';
    try {
      const json = (await response.json()) as { reason?: unknown };
      if (typeof json?.reason === 'string') reason = json.reason;
    } catch {
      // Ignore non-JSON error responses.
    }

    if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') {
      this.cachedJwt = null;
    }
    if (GONE_REASONS.has(reason)) {
      return { outcome: 'gone', statusCode: response.status, reason };
    }
    console.warn('[push-cf] APNs rejected notification', {
      platform: 'ios',
      env: targetEnv,
      statusCode: response.status,
      reason: reason || 'unknown',
    });
    return { outcome: 'rejected', statusCode: response.status, reason: reason || undefined };
  }
}

let sharedApns: { fingerprint: string; client: ApnsClient } | null = null;

export function getSharedApnsClient(config: ApnsConfig, fetchImpl?: FetchLike): ApnsClient {
  const useDefaultFetch = !fetchImpl || fetchImpl === globalThis.fetch;
  const fingerprint = `${config.teamId}:${config.keyId}:${config.topic}:${config.defaultEnvironment}:${config.originOverride ?? ''}:${config.privateKeyPem.length}`;
  if (sharedApns && sharedApns.fingerprint === fingerprint && useDefaultFetch) {
    return sharedApns.client;
  }
  const client = new ApnsClient(config, useDefaultFetch ? undefined : fetchImpl);
  if (useDefaultFetch) {
    sharedApns = { fingerprint, client };
  }
  return client;
}
