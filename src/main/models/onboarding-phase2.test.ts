import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { createCoreSecrets } from '../core/secrets';
import { openWorkspace } from '../storage/sqlite';
import { redactText } from '../diagnostics/redact';
import { createChatGptSiwcService } from './chatgpt-siwc';
import {
  classifyChatGptUpstreamError,
  createChatGptSseUnwrapper,
  normalizeChatGptResponsesRequest,
} from './chatgpt-siwc-adapter';
import { buildModelReadinessSummary, createColdStartProbe } from './cold-start-probe';
import { probeEnvApiKeys, resolveEnvApiKeyForImport } from './env-api-keys';
import { createModels } from './index';
import { createOAuthService } from './oauth';
import { piProxy } from './pi-proxy';
import { providerFamily } from './provider-pools';
import { TABLE } from './routes';
import type { Connection, Model, Secrets } from './types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTestSecrets(
  available = true,
  failNextSet = false,
): Secrets & {
  setAvailable(v: boolean): void;
  setFailSet(v: boolean): void;
  rawMap: Map<string, string>;
} {
  let ok = available;
  let shouldFailSet = failNextSet;
  const rawMap = new Map<string, string>();
  return {
    rawMap,
    setAvailable(v: boolean) {
      ok = v;
    },
    setFailSet(v: boolean) {
      shouldFailSet = v;
    },
    async isAvailable() {
      return ok;
    },
    async get(id: string) {
      return rawMap.get(id);
    },
    async set(id: string, value: string) {
      if (!ok || shouldFailSet) throw new Error('KEYCHAIN_WRITE_FAILED');
      rawMap.set(id, value);
    },
    async remove(id: string) {
      rawMap.delete(id);
    },
  };
}

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid = 'k1',
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign('sha256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

describe('Phase 2 — OpenAI SIWC Auth Lifecycle, Rotation & Security', () => {
  it('enforces fail-closed safeStorage, dynamic registration reuse, plan-usage upgrade, anti-account-swap, single-flight rotation, and remote revocation', async () => {
    const dir = makeTempDir('th-siwc-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeTestSecrets(false);
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

      const issuer = 'https://auth.openai.com';
      const apiBase = 'https://api.openai.com/v1';

      const currentNow = 1_700_000_000_000;
      let nextSub = 'sub-alice-001';
      let nextGrantDirectScope = false; // First login simulates plan-usage-off
      let refreshCount = 0;
      let nextRefreshMode: 'ok' | 'transient_503' | 'invalid_grant' = 'ok';
      let revokeCalls = 0;
      const seenAuthClientIds: string[] = [];
      let lastNonce = '';

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return new Response(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/oauth/authorize`,
              token_endpoint: `${issuer}/oauth/token`,
              jwks_uri: `${issuer}/oauth/jwks`,
              revocation_endpoint: `${issuer}/oauth/revoke`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url === `${issuer}/oauth/jwks`) {
          return new Response(JSON.stringify({ keys: [pubJwk] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === `${issuer}/oauth/token`) {
          const bodyStr = String(init?.body ?? '');
          const params = new URLSearchParams(bodyStr);
          const grantType = params.get('grant_type');
          if (grantType === 'authorization_code') {
            seenAuthClientIds.push(params.get('client_id') ?? '');
            const idToken = signRs256Jwt(
              {
                iss: issuer,
                aud: 'oaiapp_assigned_42',
                sub: nextSub,
                email: 'alice@example.com',
                nonce: lastNonce,
                exp: Math.floor(currentNow / 1000) + 3600,
              },
              privateKey,
            );
            return new Response(
              JSON.stringify({
                access_token: nextGrantDirectScope ? 'siwc_at_connected_001' : 'siwc_at_noplan_001',
                refresh_token: 'siwc_rt_001',
                id_token: idToken,
                client_id: 'oaiapp_assigned_42',
                expires_in: 3600,
                scope: nextGrantDirectScope
                  ? 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
                  : 'openid profile email offline_access',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (grantType === 'refresh_token') {
            refreshCount += 1;
            if (nextRefreshMode === 'transient_503') {
              return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 });
            }
            if (nextRefreshMode === 'invalid_grant') {
              return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
            }
            return new Response(
              JSON.stringify({
                access_token: `siwc_at_rotated_${refreshCount}`,
                refresh_token: `siwc_rt_rotated_${refreshCount}`,
                expires_in: 3600,
                scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
        }
        if (url === `${apiBase}/models`) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'gpt-5.5', display_name: 'GPT-5.5' },
                { id: 'gpt-5.4-mini', display_name: 'GPT-5.4 mini' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url === `${issuer}/oauth/revoke`) {
          revokeCalls += 1;
          return new Response('', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      let connectedCalls = 0;
      const service = createChatGptSiwcService({
        store,
        secrets,
        issuer,
        apiBaseUrl: apiBase,
        fetchImpl: mockFetch,
        now: () => currentNow,
        onConnected: async (ctx) => {
          connectedCalls += 1;
          return { connectionId: 'conn-siwc-1', modelCount: ctx.models.length };
        },
      });

      // 1. Fail-closed when safeStorage is unavailable
      const unsupported = await service.status();
      assert.equal(unsupported.state, 'unsupported');
      assert.equal(unsupported.supported, false);
      const deniedStart = await service.startSignIn();
      assert.equal(deniedStart.state, 'unsupported');

      // 2. Enable safeStorage -> start first sign-in with dynamic_agent_client
      secrets.setAvailable(true);
      const started1 = await service.startSignIn();
      assert.equal(started1.state, 'signing-in');
      assert.ok(started1.authUrl);
      const authUrl1 = new URL(started1.authUrl);
      assert.equal(authUrl1.searchParams.get('client_id'), 'dynamic_agent_client');
      assert.equal(authUrl1.searchParams.get('agent_name_hint'), 'TideHand');
      assert.ok(authUrl1.searchParams.get('ext_agent_host_id'));
      lastNonce = authUrl1.searchParams.get('nonce')!;
      const state1 = authUrl1.searchParams.get('state')!;
      const redirect1 = authUrl1.searchParams.get('redirect_uri')!;

      // Complete via manual callback URL paste (firewall fallback) -> lands in plan-usage-off
      const after1 = await service.submitCallbackUrl(`${redirect1}?code=code-1&state=${state1}`);
      assert.equal(after1.state, 'plan-usage-off');
      assert.equal(after1.accountEmail, 'al***@example.com');
      assert.equal(connectedCalls, 0);

      // 3. Upgrade with consent=true -> reuses assigned oaiapp_assigned_42 + sends prompt=consent
      nextGrantDirectScope = true;
      const started2 = await service.startSignIn({ consent: true });
      assert.equal(started2.state, 'signing-in');
      const authUrl2 = new URL(started2.authUrl!);
      assert.equal(authUrl2.searchParams.get('client_id'), 'oaiapp_assigned_42');
      assert.equal(authUrl2.searchParams.get('prompt'), 'consent');
      lastNonce = authUrl2.searchParams.get('nonce')!;
      const after2 = await service.submitCallbackUrl(
        `${authUrl2.searchParams.get('redirect_uri')}?code=code-2&state=${authUrl2.searchParams.get('state')}`,
      );
      assert.equal(after2.state, 'connected');
      assert.equal(after2.connectionId, 'conn-siwc-1');
      assert.equal(after2.modelCount, 2);
      assert.equal(connectedCalls, 1);
      assert.deepEqual(seenAuthClientIds, ['dynamic_agent_client', 'oaiapp_assigned_42']);

      // 4. Verify openai-chatgpt shares 'openai' vendor pool with Codex & OpenAI API
      const siwcConn = { id: 'c1', kind: 'pi', presetId: CHATGPT_SIWC_PRESET_ID } as Connection;
      assert.equal(providerFamily(siwcConn)?.key, 'openai');

      // 5. Concurrent single-flight force refresh -> strictly 1 upstream refresh request
      const [r1, r2, r3] = await Promise.all([
        service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
        service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
        service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
      ]);
      assert.equal(refreshCount, 1);
      assert.equal(r1?.apiKey, 'siwc_at_rotated_1');
      assert.equal(r2?.apiKey, 'siwc_at_rotated_1');
      assert.equal(r3?.apiKey, 'siwc_at_rotated_1');

      // 6. Persist-before-use: if secrets.set fails during refresh, reject & stay temporarily-unavailable
      secrets.setFailSet(true);
      await assert.rejects(
        () => service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
        /KEYCHAIN_UNAVAILABLE/,
      );
      assert.equal((await service.status()).state, 'temporarily-unavailable');
      secrets.setFailSet(false);

      // 7. Transient 503 preserves stored credentials
      nextRefreshMode = 'transient_503';
      await assert.rejects(
        () => service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
        /MODEL_ENDPOINT_FAILED/,
      );
      assert.equal((await service.status()).state, 'temporarily-unavailable');
      assert.ok(secrets.rawMap.has('model-chatgpt-siwc'), 'Transient 503 must preserve encrypted credentials');

      // 8. Terminal invalid_grant clears tokens, retains clientId, transitions to needs-sign-in
      nextRefreshMode = 'invalid_grant';
      await assert.rejects(
        () => service.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }),
        /MODEL_AUTH_REQUIRED/,
      );
      assert.equal((await service.status()).state, 'needs-sign-in');
      assert.equal(secrets.rawMap.has('model-chatgpt-siwc'), false);

      // 9. Anti-account-swap: re-authorizing with a different `sub` is rejected
      nextSub = 'sub-bob-999';
      const startedSwap = await service.startSignIn();
      const swapUrl = new URL(startedSwap.authUrl!);
      assert.equal(swapUrl.searchParams.get('client_id'), 'oaiapp_assigned_42');
      lastNonce = swapUrl.searchParams.get('nonce')!;
      const afterSwap = await service.submitCallbackUrl(
        `${swapUrl.searchParams.get('redirect_uri')}?code=code-swap&state=${swapUrl.searchParams.get('state')}`,
      );
      assert.notEqual(afterSwap.state, 'connected');
      assert.equal(secrets.rawMap.has('model-chatgpt-siwc'), false);

      // 10. Restore valid user, connect, then signOut -> invokes remote revocation & preserves registration
      nextSub = 'sub-alice-001';
      const startedOk = await service.startSignIn();
      const okUrl = new URL(startedOk.authUrl!);
      lastNonce = okUrl.searchParams.get('nonce')!;
      await service.submitCallbackUrl(
        `${okUrl.searchParams.get('redirect_uri')}?code=code-ok&state=${okUrl.searchParams.get('state')}`,
      );
      assert.equal((await service.status()).state, 'connected');

      const afterOut = await service.signOut();
      assert.equal(afterOut.state, 'signed-out');
      assert.equal(afterOut.remoteRevocationConfirmed, true);
      assert.equal(revokeCalls, 1);
      assert.equal(secrets.rawMap.has('model-chatgpt-siwc'), false);

      // 11. Log redaction integration via createCoreSecrets
      const coreSecrets = createCoreSecrets(store, {
        isAvailable: async () => true,
        encrypt: async (p) => Buffer.from(p, 'utf8'),
        decrypt: async (c) => ({ result: c.toString('utf8'), shouldReEncrypt: false }),
      });
      await coreSecrets.set('siwc-redact-test', 'siwc_super_secret_token_xyz123456789');
      const redacted = redactText('Bearer siwc_super_secret_token_xyz123456789 leaked');
      assert.equal(redacted.includes('siwc_super_secret_token_xyz123456789'), false);

      service.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 2 — ChatGPT SIWC Responses API Adapter & SSE Unwrapper', () => {
  it('normalizes system->developer, strips unsupported fields, wraps tidehand tools, preserves affinity headers, and unwraps chunked UTF-8 SSE', async () => {
    const normalized = normalizeChatGptResponsesRequest({
      payload: {
        model: 'gpt-5.5',
        instructions: 'Be concise',
        prompt_cache_options: { ttl: '1h' },
        prompt_cache_retention: '24h',
        prompt_cache_key: 'conv-cache-key-77',
        reasoning: { effort: 'high' },
        input: [
          { role: 'system', content: 'System rule' },
          { role: 'user', content: 'Hello' },
          { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' },
        ],
        tools: [
          { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: {} } },
          { type: 'web_search' },
        ],
        tool_choice: { type: 'function', name: 'tidehand.read_file' },
      },
      incomingHeaders: {
        'x-client-request-id': 'req-abc-123',
        'x-unlisted-header': 'should-drop',
      },
    });

    assert.equal(normalized.body.store, false);
    assert.equal(normalized.body.stream, true);
    assert.equal('instructions' in normalized.body, false);
    assert.equal('prompt_cache_options' in normalized.body, false);
    assert.equal('prompt_cache_retention' in normalized.body, false);
    assert.deepEqual(normalized.body.include, ['reasoning.encrypted_content']);

    const inputItems = normalized.body.input as Array<Record<string, unknown>>;
    assert.equal(inputItems[0]?.role, 'developer');
    assert.equal(inputItems[1]?.role, 'developer');
    assert.equal(inputItems[3]?.namespace, 'tidehand');

    const tools = normalized.body.tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 2);
    assert.equal(tools[0]?.type, 'web_search');
    assert.equal(tools[1]?.type, 'namespace');
    assert.equal(tools[1]?.name, 'tidehand');
    assert.equal((normalized.body.tool_choice as Record<string, unknown>).name, 'read_file');

    assert.equal(normalized.extraHeaders['session-id'], 'conv-cache-key-77');
    assert.equal(normalized.extraHeaders['x-client-request-id'], 'req-abc-123');
    assert.equal('x-unlisted-header' in normalized.extraHeaders, false);

    // Chunked UTF-8 + multi-line SSE unwrapping
    const ssePayload = [
      'event: response.output_item.added',
      `data: ${JSON.stringify({
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          namespace: 'tidehand',
          name: 'tidehand.read_file',
          arguments: '{"note":"中文测试"}',
        },
      })}`,
      '',
      'event: response.completed',
      `data: ${JSON.stringify({
        type: 'response.completed',
        response: {
          output: [{ type: 'function_call', namespace: 'tidehand', name: 'read_file', arguments: '{}' }],
        },
      })}`,
      '',
      '',
    ].join('\n');

    const rawBytes = Buffer.from(ssePayload, 'utf8');
    // Split mid-UTF-8 byte boundaries to verify StringDecoder integrity!
    const chunks: Buffer[] = [];
    for (let i = 0; i < rawBytes.length; i += 7) {
      chunks.push(rawBytes.subarray(i, i + 7));
    }

    const unwrapper = createChatGptSseUnwrapper();
    let result = '';
    unwrapper.on('data', (chunk) => {
      result += String(chunk);
    });
    await new Promise<void>((resolve, reject) => {
      unwrapper.on('end', resolve);
      unwrapper.on('error', reject);
      Readable.from(chunks).pipe(unwrapper);
    });

    assert.equal(result.includes('"namespace":"tidehand"'), false);
    assert.equal(result.includes('"name":"read_file"'), true);
    assert.equal(result.includes('中文测试'), true);

    assert.equal(
      classifyChatGptUpstreamError(403, JSON.stringify({ error: { code: 'subscription_sharing_disabled' } })),
      'MODEL_PLAN_USAGE_DISABLED',
    );
    assert.equal(
      classifyChatGptUpstreamError(429, JSON.stringify({ error: { code: 'subscription_sharing_quota_exceeded' } })),
      'MODEL_RATE_LIMITED',
    );
    assert.equal(classifyChatGptUpstreamError(302, ''), 'MODEL_REDIRECT_BLOCKED');
  });
});

describe('Phase 2 — OAuth Hardening (Copilot Token Exchange, xAI Port Fallback, Manual Callback URL)', () => {
  it('exchanges GitHub Copilot gho_* for short-lived session token with 5-min pre-expiry single-flight refresh', async () => {
    const secrets = makeTestSecrets(true);
    let currentNow = 1_700_000_000_000;
    let exchangeCalls = 0;

    await secrets.set(
      'secret-copilot',
      JSON.stringify({
        apiKey: 'gho_long_lived_master_token',
        oauth: {
          access_token: 'gho_long_lived_master_token',
          obtained_at: currentNow,
          presetId: 'github-copilot',
          tokenUrl: 'https://github.com/login/oauth/access_token',
          clientId: 'Iv1.b507a08c87ecfe98',
        },
      }),
    );

    const oauth = createOAuthService(secrets, {
      now: () => currentNow,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/copilot_internal/v2/token')) {
          exchangeCalls += 1;
          const headers = new Headers(init?.headers);
          assert.equal(headers.get('authorization'), 'token gho_long_lived_master_token');
          return new Response(
            JSON.stringify({
              token: `copilot_session_${exchangeCalls}`,
              expires_at: Math.floor((currentNow + 30 * 60_000) / 1000),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 3 concurrent calls -> 1 token exchange
    const [a, b, c] = await Promise.all([
      oauth.resolveCredentials('secret-copilot'),
      oauth.resolveCredentials('secret-copilot'),
      oauth.resolveCredentials('secret-copilot'),
    ]);
    assert.equal(exchangeCalls, 1);
    assert.equal(a?.apiKey, 'copilot_session_1');
    assert.equal(b?.apiKey, 'copilot_session_1');
    assert.equal(c?.apiKey, 'copilot_session_1');

    // Within margin (>5 min remaining) -> cache hit
    currentNow += 20 * 60_000;
    const cached = await oauth.resolveCredentials('secret-copilot');
    assert.equal(exchangeCalls, 1);
    assert.equal(cached?.apiKey, 'copilot_session_1');

    // Inside 5-min pre-expiry window -> proactively refreshes once
    currentNow += 6 * 60_000;
    const refreshed = await oauth.resolveCredentials('secret-copilot');
    assert.equal(exchangeCalls, 2);
    assert.equal(refreshed?.apiKey, 'copilot_session_2');

    // Long-lived gho_* token remains untouched in Secrets
    const stored = JSON.parse((await secrets.get('secret-copilot'))!);
    assert.equal(stored.oauth.access_token, 'gho_long_lived_master_token');
    oauth.close();
  });

  it('falls back xAI OAuth to Device Code on EADDRINUSE and supports manual callback URL paste for PKCE', async () => {
    const secrets = makeTestSecrets(true);
    // Occupy a local port to force EADDRINUSE on grok-oidc
    const blocker = createServer((_, res) => res.end());
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as { port: number }).port;

    const oauth = createOAuthService(secrets, {
      callbackPortOverride: occupiedPort,
      sleep: (ms, signal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, Math.min(ms, 40));
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('MODEL_LOGIN_CANCELLED'));
            },
            { once: true },
          );
        }),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('openid-configuration')) {
          return new Response(
            JSON.stringify({
              authorization_endpoint: 'https://auth.x.ai/oauth2/authorize',
              token_endpoint: 'https://auth.x.ai/oauth2/token',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/device/code')) {
          return new Response(
            JSON.stringify({
              device_code: 'dev-code-xai',
              user_code: 'XAI-9999',
              verification_uri: 'https://accounts.x.ai/device',
              expires_in: 300,
              interval: 1,
            }),
            { status: 200 },
          );
        }
        if (url.includes('auth.x.ai/oauth2/token')) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 });
        }
        if (url.includes('openrouter.ai/api/v1/auth/keys')) {
          return new Response(JSON.stringify({ key: 'sk-or-pasted-callback-token' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      // 1. xAI port occupied -> auto-falls back to device-code flow
      const xaiSession = await oauth.start('xai-api');
      assert.equal(xaiSession.flow, 'device-code');
      assert.equal(xaiSession.phase, 'device-code');
      assert.equal(xaiSession.userCode, 'XAI-9999');
      oauth.cancel(xaiSession.sessionId);

      // 2. OpenRouter PKCE -> complete via manual pasted callback URL without hitting loopback HTTP
      const oauth2 = createOAuthService(secrets, {
        fetchImpl: async (input) => {
          if (String(input).includes('openrouter.ai/api/v1/auth/keys')) {
            return new Response(JSON.stringify({ key: 'sk-or-pasted-callback-token' }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });
      const orSession = await oauth2.start('openrouter');
      assert.equal(orSession.phase, 'pending');
      assert.ok(orSession.authUrl);
      const orCallbackUrl = new URL(new URL(orSession.authUrl).searchParams.get('callback_url')!);
      const orState = orCallbackUrl.searchParams.get('state');
      assert.ok(orState);
      const done = await oauth2.submitCallbackUrl(
        orSession.sessionId,
        `http://127.0.0.1:12345/callback?code=or-manual-code&state=${encodeURIComponent(orState)}`,
      );
      assert.equal(done.phase, 'authorized');
      const consumed = oauth2.consumeAuthorized(orSession.sessionId);
      assert.equal(consumed.blob.access_token, 'sk-or-pasted-callback-token');
      oauth2.close();
    } finally {
      oauth.close();
      blocker.close();
    }
  });
});

describe('Phase 2 — Env API Key Masked Detection & Explicit Confirmed Import (D3=A)', () => {
  it('detects allowlisted env vars read-only with masked tails only and surfaces them in cold-start probe', async () => {
    const dir = makeTempDir('th-env-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const fakeEnv = {
        OPENAI_API_KEY: 'sk-proj-secret-value-9f2a',
        DEEPSEEK_API_KEY: 'sk-deepseek-real-key-44bb',
        ANTHROPIC_API_KEY: 'your-api-key', // placeholder must be ignored
        CUSTOM_RANDOM_SECRET: 'should-never-probe-this',
      };

      const detected = probeEnvApiKeys(fakeEnv, []);
      assert.equal(detected.length, 2);
      assert.deepEqual(
        detected.map((d) => ({ envVar: d.envVar, maskedTail: d.maskedTail, presetId: d.presetId })),
        [
          { envVar: 'OPENAI_API_KEY', maskedTail: '…9f2a', presetId: 'openai-api' },
          { envVar: 'DEEPSEEK_API_KEY', maskedTail: '…44bb', presetId: 'deepseek' },
        ],
      );
      assert.equal(JSON.stringify(detected).includes('sk-proj-secret-value'), false);

      // Probe surfaces both ChatGPT SIWC (Tier B) and masked env keys (Tier C) without raw secrets
      const probe = createColdStartProbe({
        store,
        runtimes: {},
        homeDir: dir,
        env: fakeEnv,
        fetchImpl: async () => {
          throw new Error('offline');
        },
      });
      const res = await probe.run({ language: 'en' });
      assert.ok(res.candidates.some((c) => c.kind === 'chatgpt_siwc' && c.actionType === 'start_chatgpt_siwc'));
      const envCandidates = res.candidates.filter((c) => c.kind === 'env_api_key');
      assert.equal(envCandidates.length, 2);
      assert.equal(JSON.stringify(res).includes('sk-proj-secret-value'), false);
      assert.equal(JSON.stringify(res).includes('sk-deepseek-real-key'), false);

      // Main-process-only resolution validates allowlist strictly
      const resolved = resolveEnvApiKeyForImport('OPENAI_API_KEY', fakeEnv);
      assert.equal(resolved.apiKey, 'sk-proj-secret-value-9f2a');
      assert.equal(resolved.preset.id, 'openai-api');
      assert.throws(() => resolveEnvApiKeyForImport('CUSTOM_RANDOM_SECRET', fakeEnv), /INVALID_FIELD/);

      // End-to-end models.importEnvApiKey populates TABLE.model so readyCount >= 1 immediately
      const prevDeepSeek = process.env.DEEPSEEK_API_KEY;
      process.env.DEEPSEEK_API_KEY = 'sk-deepseek-real-key-44bb';
      try {
        const models = createModels(store, makeTestSecrets(true), {
          runtimeRoot: join(dir, 'runtimes'),
          dataRoot: dir,
          startRuntimeUpdateScheduler: false,
        });
        const imported = (await models.handlers['models.importEnvApiKey']!({
          envVar: 'DEEPSEEK_API_KEY',
          confirm: true,
        })) as Record<string, unknown>;
        assert.equal(imported.envVar, 'DEEPSEEK_API_KEY');
        const savedModels = store.list<Model>(TABLE.model);
        assert.ok(savedModels.length > 0, 'Expected preset models to be persisted on env API key import');
        const readiness = buildModelReadinessSummary(store, 0);
        assert.ok(readiness.readyCount >= 1, `Expected readyCount >= 1 after env import, got ${readiness.readyCount}`);
      } finally {
        if (prevDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY;
        else process.env.DEEPSEEK_API_KEY = prevDeepSeek;
      }

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 2 CR Regression — piProxy SIWC Responses Multi-Turn & Security Hardening', () => {
  it('replaces pi placeholder input with real messages, accepts flat Responses tools, and completes Round 2 function_call_output continuation', async () => {
    const upstreamRequests: Array<Record<string, unknown>> = [];
    const upstreamServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      upstreamRequests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (upstreamRequests.length === 1) {
        res.end(
          [
            `data: ${JSON.stringify({
              type: 'response.output_item.added',
              item: {
                type: 'function_call',
                id: 'fc_1',
                call_id: 'call_read_1',
                namespace: 'tidehand',
                name: 'read_file',
                arguments: '{"path":"README.md"}',
              },
            })}`,
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } },
            })}`,
            '',
          ].join('\n\n'),
        );
      } else {
        res.end(
          [
            `data: ${JSON.stringify({
              type: 'response.output_text.delta',
              delta: 'Done reading README.',
            })}`,
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: { status: 'completed', usage: { input_tokens: 20, output_tokens: 8 } },
            })}`,
            '',
          ].join('\n\n'),
        );
      }
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = upstreamServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const upstreamBase = `http://127.0.0.1:${addr.port}/v1`;

    const realMessages = [
      { role: 'system' as const, content: 'REAL_SYSTEM_PROMPT' },
      { role: 'user' as const, content: 'Inspect README.md' },
    ];
    let toolCalls = 0;

    const proxy = await piProxy({
      connection: {
        id: 'conn-siwc-1',
        name: 'ChatGPT (SIWC)',
        kind: 'pi',
        presetId: CHATGPT_SIWC_PRESET_ID,
        protocol: 'openai-responses',
        baseUrl: upstreamBase,
        enabled: true,
        identityEpoch: 1,
        version: 1,
        createdAt: Date.now(),
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'gpt-5.5',
      protocol: 'openai-responses',
      endpoint: upstreamBase,
      credentials: { apiKey: 'siwc-access-token' },
      messages: realMessages,
      tools: [
        {
          name: 'read_file',
          description: 'Read a workspace file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      callTool: async (_id, name, args) => {
        toolCalls += 1;
        return { ok: true, name, args, content: 'Hello from README' };
      },
      signal: new AbortController().signal,
      sessionMode: 'new_ephemeral',
      ask: async () => ({}),
      sent: () => {},
      accepted: () => {},
      delta: () => {},
    });

    try {
      // Round 1: pi sends JSON.stringify(messages) placeholder + flat OpenAI Responses function tool
      const r1 = await fetch(`${proxy.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.5',
          stream: true,
          input: [{ role: 'user', content: JSON.stringify(realMessages) }],
          tools: [
            {
              type: 'function',
              name: 'read_file',
              description: 'Read a workspace file',
              parameters: { type: 'object' },
            },
          ],
        }),
      });
      assert.equal(r1.status, 200, `Round 1 failed (${proxy.error()}): ${await r1.clone().text()}`);
      const r1Sse = await r1.text();
      assert.ok(r1Sse.includes('"name":"read_file"'));
      assert.equal(r1Sse.includes('"namespace":"tidehand"'), false, 'Expected SSE unwrapper to strip namespace');

      // Verify Round 1 outbound request replaced placeholder with real developer + user messages and wrapped tools
      assert.equal(upstreamRequests.length, 1);
      const req1Input = upstreamRequests[0]!.input as Array<Record<string, unknown>>;
      assert.equal(req1Input[0]?.role, 'developer');
      assert.equal(req1Input[0]?.content, 'REAL_SYSTEM_PROMPT');
      assert.equal(req1Input[1]?.role, 'user');
      assert.equal(req1Input[1]?.content, 'Inspect README.md');
      assert.equal(JSON.stringify(req1Input).includes('\\"REAL_SYSTEM_PROMPT\\"'), false);
      const req1Tools = upstreamRequests[0]!.tools as Array<Record<string, unknown>>;
      assert.equal(req1Tools[0]?.type, 'namespace');
      assert.equal(req1Tools[0]?.name, 'tidehand');

      // Tool callback via /tool
      const toolRes = await fetch(`${proxy.baseUrl}/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'call_read_1', name: 'read_file', input: { path: 'README.md' } }),
      });
      assert.equal(toolRes.status, 200);
      assert.equal(toolCalls, 1);

      // Round 2: pi sends placeholder + function_call + function_call_output in content.input
      const r2 = await fetch(`${proxy.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.5',
          stream: true,
          input: [
            { role: 'user', content: JSON.stringify(realMessages) },
            {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_read_1',
              name: 'read_file',
              arguments: '{"path":"README.md"}',
            },
            {
              type: 'function_call_output',
              call_id: 'call_read_1',
              output: '{"ok":true,"content":"Hello from README"}',
            },
          ],
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
        }),
      });
      assert.equal(r2.status, 200, `Round 2 failed: ${await r2.clone().text()}`);
      const r2Sse = await r2.text();
      assert.ok(r2Sse.includes('Done reading README.'));

      // Verify Round 2 outbound request preserved real messages + verified function_call (with namespace) + output
      assert.equal(upstreamRequests.length, 2);
      const req2Input = upstreamRequests[1]!.input as Array<Record<string, unknown>>;
      assert.equal(req2Input[0]?.role, 'developer');
      assert.equal(req2Input[0]?.content, 'REAL_SYSTEM_PROMPT');
      assert.equal(req2Input[1]?.role, 'user');
      assert.equal(req2Input[1]?.content, 'Inspect README.md');
      assert.equal(req2Input[2]?.type, 'function_call');
      assert.equal(req2Input[2]?.namespace, 'tidehand');
      assert.equal(req2Input[3]?.type, 'function_call_output');
      assert.equal(req2Input[3]?.call_id, 'call_read_1');
    } finally {
      await proxy.close();
      upstreamServer.close();
    }
  });

  it('rejects mismatched OIDC discovery issuer, tolerates stray invalid loopback callback, fires onAuthLost, and supports forgetAccount switch', async () => {
    const dir = makeTempDir('th-siwc-hardening-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeTestSecrets(true);
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
      const issuer = 'https://auth.openai.com';

      // 1. Mismatched OIDC discovery issuer must throw MODEL_PROTOCOL_ERROR
      const badIssuerSiwc = createChatGptSiwcService({
        store,
        secrets,
        issuer,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              issuer: 'https://evil.example.com',
              authorization_endpoint: `${issuer}/oauth/authorize`,
              token_endpoint: `${issuer}/oauth/token`,
              jwks_uri: `${issuer}/oauth/jwks`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      await assert.rejects(
        () => badIssuerSiwc.startSignIn(),
        (err: unknown) => err instanceof Error && err.message.includes('MODEL_PROTOCOL_ERROR'),
      );

      // 2. Stray invalid state on loopback must NOT abort active session; forgetAccount allows switching sub; onAuthLost fires on invalid_grant
      let nextSub = 'sub-first-user';
      let lastNonce = '';
      let refreshShouldFail = false;
      const authLostIds: Array<string | undefined> = [];

      const siwc = createChatGptSiwcService({
        store,
        secrets,
        issuer,
        onConnected: async () => ({ connectionId: 'conn-siwc-test', modelCount: 2 }),
        onAuthLost: (connId) => {
          authLostIds.push(connId);
        },
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === `${issuer}/.well-known/openid-configuration`) {
            return new Response(
              JSON.stringify({
                issuer,
                authorization_endpoint: `${issuer}/oauth/authorize`,
                token_endpoint: `${issuer}/oauth/token`,
                jwks_uri: `${issuer}/oauth/jwks`,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === `${issuer}/oauth/jwks`) {
            return new Response(JSON.stringify({ keys: [pubJwk] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === `${issuer}/oauth/token`) {
            const params = new URLSearchParams(String(init?.body ?? ''));
            if (params.get('grant_type') === 'refresh_token' && refreshShouldFail) {
              return new Response(JSON.stringify({ error: 'invalid_grant' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            }
            const idToken = signRs256Jwt(
              {
                iss: issuer,
                sub: nextSub,
                aud: 'cid-test-1',
                nonce: lastNonce,
                exp: Math.floor(Date.now() / 1000) + 3600,
                email: `${nextSub}@example.com`,
              },
              privateKey,
            );
            return new Response(
              JSON.stringify({
                access_token: `at-${nextSub}`,
                refresh_token: `rt-${nextSub}`,
                id_token: idToken,
                client_id: 'cid-test-1',
                scope: 'openid profile email offline_access chatgpt.tokens.use.direct',
                expires_in: 3600,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.5' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const started = await siwc.startSignIn();
      assert.equal(started.state, 'signing-in');
      const authParsed = new URL(started.authUrl!);
      const redirectUri = authParsed.searchParams.get('redirect_uri')!;
      const validState = authParsed.searchParams.get('state')!;
      lastNonce = authParsed.searchParams.get('nonce')!;

      // Stray invalid state request returns 400 but leaves session alive!
      const badCb = await fetch(`${redirectUri}?code=bogus&state=wrong-state`);
      assert.equal(badCb.status, 400);
      assert.equal((await siwc.status()).state, 'signing-in');

      // Real callback still succeeds cleanly!
      const goodCb = await fetch(`${redirectUri}?code=valid-code&state=${encodeURIComponent(validState)}`);
      assert.equal(goodCb.status, 200);
      const deadline = Date.now() + 3_000;
      while ((await siwc.status()).state !== 'connected' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await siwc.status()).state, 'connected');

      // Terminal refresh failure triggers onAuthLost callback
      refreshShouldFail = true;
      await assert.rejects(() => siwc.resolveCredentials('model-chatgpt-siwc', { forceRefresh: true }));
      assert.deepEqual(authLostIds, ['conn-siwc-test']);

      // Sign out with forgetAccount: true clears verifiedSub so a different ChatGPT account can sign in
      refreshShouldFail = false;
      await siwc.signOut({ forgetAccount: true });
      nextSub = 'sub-second-user';
      const started2 = await siwc.startSignIn();
      const auth2 = new URL(started2.authUrl!);
      lastNonce = auth2.searchParams.get('nonce')!;
      const cb2 = await fetch(
        `${auth2.searchParams.get('redirect_uri')!}?code=valid-code-2&state=${encodeURIComponent(auth2.searchParams.get('state')!)}`,
      );
      assert.equal(cb2.status, 200);
      const deadline2 = Date.now() + 3_000;
      while ((await siwc.status()).state !== 'connected' && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await siwc.status()).state, 'connected');

      siwc.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
