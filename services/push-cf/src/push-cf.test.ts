import { describe, expect, it } from 'vitest';
import { encodeBase64Url, signBlindPushDispatch, type BlindPushDispatchRequest } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { ApnsClient, normalizeApnsCollapseId } from './apns';
import { FcmClient } from './fcm';
import { handlePushRequest } from './index';
import type { Env, FetchLike } from './types';

function arrayBufferToPem(buf: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

function decodeBase64UrlToBytes(b64u: string): Uint8Array {
  let b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const VALID_APNS_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SAMPLE_SEALED = {
  v: 1 as const,
  salt: 'AAAAAAAAAAAAAAAAAAAAAA',
  iv: 'BBBBBBBBBBBBBBBB',
  ct: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
};

describe('services/push-cf', () => {
  it('signs real ES256 APNs JWTs, routes sandbox vs production, caches token for 50m, and normalizes long collapseId', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pkcs8 = (await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)) as ArrayBuffer;
    const privateKeyPem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');

    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    let fakeNow = 1_700_000_000_000;
    const client = new ApnsClient(
      {
        privateKeyPem,
        keyId: 'KEY1234567',
        teamId: 'TEAM123456',
        topic: 'com.fiftysea.tidehand.mobile',
        defaultEnvironment: 'production',
      },
      async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(null, { status: 200 });
      },
      () => fakeNow,
    );

    const longCollapse = 'th:' + 'x'.repeat(90);
    const resProd = await client.send({
      hostId: 'host-1',
      deviceId: 'dev-1',
      platform: 'ios',
      pushToken: VALID_APNS_TOKEN,
      collapseId: longCollapse,
      sealedPayload: SAMPLE_SEALED,
      apnsEnvironment: 'production',
    });
    expect(resProd.outcome).toBe('sent');
    expect(calls[0]!.url).toBe(`https://api.push.apple.com/3/device/${VALID_APNS_TOKEN}`);
    expect(calls[0]!.headers.get('apns-topic')).toBe('com.fiftysea.tidehand.mobile');
    expect(calls[0]!.headers.get('apns-push-type')).toBe('alert');
    expect(calls[0]!.headers.get('apns-collapse-id')).toBe(await normalizeApnsCollapseId(longCollapse));
    expect((calls[0]!.headers.get('apns-collapse-id') ?? '').length).toBeLessThanOrEqual(64);

    // Verify ES256 JWT cryptographic validity using the matching P-256 public key.
    const authHeader = calls[0]!.headers.get('authorization') ?? '';
    expect(authHeader.startsWith('bearer ')).toBe(true);
    const jwt = authHeader.slice('bearer '.length);
    const [h, p, s] = jwt.split('.');
    const headerJson = JSON.parse(new TextDecoder().decode(decodeBase64UrlToBytes(h!))) as Record<string, unknown>;
    const payloadJson = JSON.parse(new TextDecoder().decode(decodeBase64UrlToBytes(p!))) as Record<string, unknown>;
    expect(headerJson).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(payloadJson.iss).toBe('TEAM123456');
    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.publicKey,
      decodeBase64UrlToBytes(s!),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(verified).toBe(true);

    // Verify payload contains ONLY generic placeholder alert + sealedPayload (zero plaintext).
    expect(calls[0]!.body).toEqual({
      aps: {
        'mutable-content': 1,
        alert: { title: 'TideHand', body: 'New notification' },
        sound: 'default',
      },
      sealedPayload: SAMPLE_SEALED,
      hostId: 'host-1',
    });

    // Within 50 minutes, JWT is reused; `development` routes to APNs sandbox host.
    fakeNow += 10 * 60 * 1000;
    const resSandbox = await client.send({
      deviceId: 'dev-1',
      platform: 'ios',
      pushToken: VALID_APNS_TOKEN,
      collapseId: 'th:host-1:att:1',
      sealedPayload: SAMPLE_SEALED,
      apnsEnvironment: 'development',
    });
    expect(resSandbox.outcome).toBe('sent');
    expect(calls[1]!.url).toBe(`https://api.sandbox.push.apple.com/3/device/${VALID_APNS_TOKEN}`);
    expect(calls[1]!.headers.get('authorization')).toBe(authHeader);

    // After 51 minutes, JWT rotates automatically.
    fakeNow += 45 * 60 * 1000;
    await client.send({
      deviceId: 'dev-1',
      platform: 'ios',
      pushToken: VALID_APNS_TOKEN,
      collapseId: 'th:host-1:att:2',
      sealedPayload: SAMPLE_SEALED,
    });
    expect(calls[2]!.headers.get('authorization')).not.toBe(authHeader);
  });

  it('reports unregistered (gone) on APNs 410 and BadDeviceToken, and invalidates cached JWT on ExpiredProviderToken', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pkcs8 = (await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)) as ArrayBuffer;
    const privateKeyPem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');

    let step = 0;
    const seenAuth: string[] = [];
    const client = new ApnsClient(
      {
        privateKeyPem,
        keyId: 'KEY9999999',
        teamId: 'TEAM999999',
        topic: 'com.fiftysea.tidehand.mobile',
        defaultEnvironment: 'production',
      },
      async (_url, init) => {
        seenAuth.push(new Headers(init?.headers).get('authorization') ?? '');
        step++;
        if (step === 1) return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
        if (step === 2) return new Response(JSON.stringify({ reason: 'BadDeviceToken' }), { status: 400 });
        if (step === 3) return new Response(JSON.stringify({ reason: 'ExpiredProviderToken' }), { status: 403 });
        return new Response(null, { status: 200 });
      },
      () => 1_700_000_000_000 + step * 2_000,
    );

    const baseReq = {
      deviceId: 'dev-1',
      platform: 'ios' as const,
      pushToken: VALID_APNS_TOKEN,
      collapseId: 'c-1',
      sealedPayload: SAMPLE_SEALED,
    };
    expect((await client.send(baseReq)).outcome).toBe('gone');
    expect((await client.send(baseReq)).outcome).toBe('gone');
    expect((await client.send(baseReq)).outcome).toBe('rejected');
    expect((await client.send(baseReq)).outcome).toBe('sent');
    expect(seenAuth[3]).not.toBe(seenAuth[2]);
  });

  it('rejects plaintext push bodies (400), oversized payloads (413), and enforces custom-domain bearer auth', async () => {
    const env: Env = {
      PUSH_ENV: 'staging',
      PUSH_GATEWAY_AUTH_TOKEN: 'secret-push-token',
    };

    const unauth = await handlePushRequest(
      new Request('https://push-staging.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-1',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    // Public dispatch MUST fail closed (503) if PUSH_GATEWAY_AUTH_TOKEN is missing.
    const unconfiguredAuth = await handlePushRequest(
      new Request('https://push-staging.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-1',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      { PUSH_ENV: 'staging' },
    );
    expect(unconfiguredAuth.status).toBe(503);
    expect(await unconfiguredAuth.json()).toEqual({
      error: { code: 'PUSH_GATEWAY_AUTH_NOT_CONFIGURED' },
    });

    // Internal Cloudflare Service Binding bypasses public bearer token check, still enforces zero-plaintext.
    const plaintext = await handlePushRequest(
      new Request('https://push-gateway.internal/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-1',
          title: 'Secret message',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      env,
    );
    expect(plaintext.status).toBe(400);
    expect(await plaintext.json()).toEqual({ error: { code: 'PLAINTEXT_PUSH_REJECTED' } });

    const oversized = await handlePushRequest(
      new Request('https://push-gateway.internal/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-1',
          sealedPayload: { ...SAMPLE_SEALED, ct: 'A'.repeat(4_000) },
        }),
      }),
      env,
    );
    expect(oversized.status).toBe(413);

    // Unconfigured APNs returns 202 { accepted: true, forwarded: false, outcome: 'unconfigured' }.
    const unconfigured = await handlePushRequest(
      new Request('https://push-gateway.internal/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-1',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      env,
    );
    expect(unconfigured.status).toBe(202);
    expect(await unconfigured.json()).toEqual({
      accepted: true,
      forwarded: false,
      outcome: 'unconfigured',
    });
  });

  it('sends data-only FCM HTTP v1 pushes with RS256 OAuth2 assertion and detects UNREGISTERED', async () => {
    const rsaPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const pkcs8 = (await crypto.subtle.exportKey('pkcs8', rsaPair.privateKey)) as ArrayBuffer;
    const privateKeyPem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');

    let fcmBody: Record<string, unknown> | null = null;
    let sendCount = 0;
    const fcm = new FcmClient(
      {
        projectId: 'tidehand-prod',
        clientEmail: 'push@tidehand-prod.iam.gserviceaccount.com',
        privateKeyPem,
        privateKeyId: 'kid-1',
      },
      async (url, init) => {
        if (String(url).includes('oauth2.googleapis.com')) {
          return new Response(JSON.stringify({ access_token: 'ya29.mock', expires_in: 3600 }), { status: 200 });
        }
        sendCount++;
        fcmBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (sendCount === 1)
          return new Response(JSON.stringify({ name: 'projects/tidehand-prod/messages/1' }), { status: 200 });
        return new Response(JSON.stringify({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
      },
    );

    const first = await fcm.send({
      hostId: 'host-1',
      deviceId: 'dev-android-1',
      platform: 'android',
      pushToken: 'fcm-device-token-123',
      collapseId: 'th:host-1:att:1',
      sealedPayload: SAMPLE_SEALED,
    });
    expect(first.outcome).toBe('sent');
    const message = (fcmBody as unknown as { message: Record<string, unknown> }).message;
    expect('notification' in message).toBe(false);
    expect((message.data as Record<string, string>).sealedPayload).toBe(JSON.stringify(SAMPLE_SEALED));

    const second = await fcm.send({
      deviceId: 'dev-android-1',
      platform: 'android',
      pushToken: 'fcm-device-token-123',
      collapseId: 'th:host-1:att:2',
      sealedPayload: SAMPLE_SEALED,
    });
    expect(second.outcome).toBe('gone');
  });

  it('verifies Ed25519 self-signed /v1/push/blind-dispatch, enforces zero plaintext, replay window, rate limits, and kill switch (AC-M17-1)', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pkcs8 = (await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)) as ArrayBuffer;
    const privateKeyPem = arrayBufferToPem(pkcs8, 'PRIVATE KEY');

    const hostSeed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(hostSeed));
    const fixedNow = 1_760_000_000_000;

    const makeSigned = (overrides: Partial<BlindPushDispatchRequest> = {}): BlindPushDispatchRequest => {
      const signed = signBlindPushDispatch(nodeCryptoProvider, hostSeed, {
        hostId: 'host-selfhosted-01',
        hostPubKey,
        ts: fixedNow,
        deviceId: 'mob-dev-01',
        platform: 'ios',
        pushToken: VALID_APNS_TOKEN,
        apnsEnvironment: 'production',
        collapseId: 'th:host-selfhosted-01:att:1',
        sealedPayload: SAMPLE_SEALED,
      });
      return { ...signed, ...overrides };
    };

    let apnsCalls = 0;
    const mockFetch = async () => {
      apnsCalls++;
      if (apnsCalls === 2) {
        return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
      }
      return new Response(null, { status: 200 });
    };

    const rateCounts = new Map<string, number>();
    const makeLimiter = (limit: number): RateLimit => ({
      async limit({ key }) {
        const next = (rateCounts.get(key) ?? 0) + 1;
        rateCounts.set(key, next);
        return { success: next <= limit };
      },
    });

    const env: Env = {
      PUSH_ENV: 'production',
      APNS_TOPIC: 'com.fiftysea.tidehand.mobile',
      APNS_KEY_P8: privateKeyPem,
      APNS_KEY_ID: 'KEYBLIND01',
      APNS_TEAM_ID: 'TEAMBLIND1',
      BLIND_PUSH_ENABLED: 'true',
      RL_BLIND_IP: makeLimiter(10),
      RL_BLIND_HOST: makeLimiter(2),
      RL_BLIND_TOKEN: makeLimiter(10),
    };

    // 1. Valid Ed25519 self-signed request succeeds with 202 and delivers via APNs.
    const okRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(makeSigned()),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(okRes.status).toBe(202);
    expect(await okRes.json()).toEqual({ accepted: true, forwarded: true, outcome: 'sent' });
    expect(apnsCalls).toBe(1);

    // 2. Tampering ciphertext invalidates signature (401 INVALID_SIGNATURE).
    const tampered = makeSigned({
      sealedPayload: { ...SAMPLE_SEALED, ct: 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' },
    });
    const tamperedRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(tampered),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(tamperedRes.status).toBe(401);
    expect(await tamperedRes.json()).toEqual({ error: { code: 'INVALID_SIGNATURE' } });

    // 3. Stale timestamp (> 5 min) rejected with 400 CLOCK_SKEW + serverTime.
    const stale = signBlindPushDispatch(nodeCryptoProvider, hostSeed, {
      hostId: 'host-selfhosted-01',
      hostPubKey,
      ts: fixedNow - 10 * 60 * 1000,
      deviceId: 'mob-dev-01',
      platform: 'ios',
      pushToken: VALID_APNS_TOKEN,
      collapseId: 'th:host-selfhosted-01:att:stale',
      sealedPayload: SAMPLE_SEALED,
    });
    const staleRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(stale),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(staleRes.status).toBe(400);
    expect(await staleRes.json()).toEqual({ error: { code: 'CLOCK_SKEW', serverTime: fixedNow } });

    // 4. Plaintext fields rejected with 400 PLAINTEXT_PUSH_REJECTED.
    const withPlaintext = { ...makeSigned(), title: 'Leaked plaintext' };
    const plainRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(withPlaintext),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(plainRes.status).toBe(400);
    expect(await plainRes.json()).toEqual({ error: { code: 'PLAINTEXT_PUSH_REJECTED' } });

    // 5. Second valid request hits APNs 410 -> reports unregistered: true.
    const goneRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(makeSigned()),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(goneRes.status).toBe(202);
    expect(await goneRes.json()).toEqual({
      accepted: true,
      forwarded: false,
      unregistered: true,
      outcome: 'gone',
    });

    // 6. Third valid request for the same host hits RL_BLIND_HOST (limit=2) -> 429 RATE_LIMITED.
    const limitedRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(makeSigned()),
      }),
      env,
      mockFetch,
      () => fixedNow,
    );
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get('retry-after')).toBe('60');

    // 7. Circuit breaker BLIND_PUSH_ENABLED=false -> 503 BLIND_PUSH_DISABLED.
    const disabledRes = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/blind-dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify(makeSigned()),
      }),
      { ...env, BLIND_PUSH_ENABLED: 'false' },
      mockFetch,
      () => fixedNow,
    );
    expect(disabledRes.status).toBe(503);
    expect(await disabledRes.json()).toEqual({ error: { code: 'BLIND_PUSH_DISABLED' } });
  });

  it('rate-limits public /v1/push/dispatch by IP while leaving internal Service Binding unrestricted (AC-CF-GOV-3)', async () => {
    const counts = new Map<string, number>();
    const rlDispatchIp: RateLimit = {
      async limit({ key }) {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return { success: next <= 1 };
      },
    };
    const env: Env = {
      PUSH_ENV: 'production',
      RL_DISPATCH_IP: rlDispatchIp,
    };
    const payload = JSON.stringify({
      deviceId: 'dev-1',
      platform: 'ios',
      pushToken: VALID_APNS_TOKEN,
      collapseId: 'c-1',
      sealedPayload: SAMPLE_SEALED,
    });

    // First public call passes IP limiter and hits 503 fail-closed auth.
    const pub1 = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.77' },
        body: payload,
      }),
      env,
    );
    expect(pub1.status).toBe(503);

    // Second public call from same IP is blocked with 429 RATE_LIMITED.
    const pub2 = await handlePushRequest(
      new Request('https://push.tidehand.app/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.77' },
        body: payload,
      }),
      env,
    );
    expect(pub2.status).toBe(429);
    expect(pub2.headers.get('retry-after')).toBe('60');

    // Internal Service Binding calls never trigger public IP rate limit.
    for (let i = 0; i < 3; i++) {
      const internal = await handlePushRequest(
        new Request('https://push-gateway.internal/v1/push/dispatch', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.77' },
          body: payload,
        }),
        env,
      );
      expect(internal.status).toBe(202);
    }
  });

  it('invokes fetch without binding ApnsClient/FcmClient as `this` (workerd Illegal invocation regression)', async () => {
    const ecPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const p8Pem = arrayBufferToPem(
      (await crypto.subtle.exportKey('pkcs8', ecPair.privateKey)) as ArrayBuffer,
      'PRIVATE KEY',
    );

    const rsaPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const rsaPem = arrayBufferToPem(
      (await crypto.subtle.exportKey('pkcs8', rsaPair.privateKey)) as ArrayBuffer,
      'PRIVATE KEY',
    );
    let apnsCalls = 0;
    let fcmCalls = 0;

    // Mimics Cloudflare workerd native `globalThis.fetch`, which throws TypeError: Illegal invocation
    // whenever invoked with a class instance as `this`.
    const strictApnsFetch: FetchLike = function (this: unknown, input) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect 'this' reference");
      }
      apnsCalls += 1;
      expect(String(input)).toContain('https://api.push.apple.com/3/device/');
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const strictFcmFetch: FetchLike = function (this: unknown, input) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect 'this' reference");
      }
      fcmCalls += 1;
      if (String(input).includes('oauth2.googleapis.com')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ name: 'projects/demo/messages/1' }), { status: 200 }));
    };

    const env: Env = {
      PUSH_ENV: 'production',
      APNS_KEY_P8: p8Pem,
      APNS_KEY_ID: 'KEY1234567',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_TOPIC: 'com.fiftysea.tidehand.mobile',
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        type: 'service_account',
        project_id: 'demo-project',
        client_email: 'push@demo-project.iam.gserviceaccount.com',
        private_key_id: 'kid-1',
        private_key: rsaPem,
      }),
    };

    const iosRes = await handlePushRequest(
      new Request('https://push-gateway.internal/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'ios-1',
          platform: 'ios',
          pushToken: VALID_APNS_TOKEN,
          collapseId: 'c-ios',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      env,
      strictApnsFetch,
    );
    expect(iosRes.status).toBe(202);
    expect(await iosRes.json()).toEqual({ accepted: true, forwarded: true, outcome: 'sent' });
    expect(apnsCalls).toBe(1);

    const androidRes = await handlePushRequest(
      new Request('https://push-gateway.internal/v1/push/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'and-1',
          platform: 'android',
          pushToken: 'fcm-token-abc',
          collapseId: 'c-and',
          sealedPayload: SAMPLE_SEALED,
        }),
      }),
      env,
      strictFcmFetch,
    );
    expect(androidRes.status).toBe(202);
    expect(await androidRes.json()).toEqual({ accepted: true, forwarded: true, outcome: 'sent' });
    expect(fcmCalls).toBe(2);

    // Also verify default `fetchImpl === undefined` path (uses globalThis.fetch with `this === globalThis`
    // and reuses the shared APNs/FCM singleton caches across back-to-back requests).
    const originalFetch = globalThis.fetch;
    let defaultApnsCalls = 0;
    let defaultOauthCalls = 0;
    let defaultFcmCalls = 0;
    const strictGlobalFetch: FetchLike = function (this: unknown, input) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect 'this' reference");
      }
      const url = String(input);
      if (url.includes('api.push.apple.com')) {
        defaultApnsCalls += 1;
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (url.includes('oauth2.googleapis.com')) {
        defaultOauthCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'ya29.shared', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      defaultFcmCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ name: 'projects/demo/messages/2' }), { status: 200 }));
    };
    globalThis.fetch = strictGlobalFetch as typeof fetch;
    try {
      for (let i = 0; i < 2; i++) {
        const res = await handlePushRequest(
          new Request('https://push-gateway.internal/v1/push/dispatch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              deviceId: `ios-default-${i}`,
              platform: 'ios',
              pushToken: VALID_APNS_TOKEN,
              collapseId: `c-ios-default-${i}`,
              sealedPayload: SAMPLE_SEALED,
            }),
          }),
          env,
        );
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ accepted: true, forwarded: true, outcome: 'sent' });
      }
      for (let i = 0; i < 2; i++) {
        const res = await handlePushRequest(
          new Request('https://push-gateway.internal/v1/push/dispatch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              deviceId: `and-default-${i}`,
              platform: 'android',
              pushToken: 'fcm-token-shared',
              collapseId: `c-and-default-${i}`,
              sealedPayload: SAMPLE_SEALED,
            }),
          }),
          env,
        );
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ accepted: true, forwarded: true, outcome: 'sent' });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(defaultApnsCalls).toBe(2);
    expect(defaultOauthCalls).toBe(1); // Shared FcmClient cached OAuth2 access token across calls.
    expect(defaultFcmCalls).toBe(2);
  });
});
