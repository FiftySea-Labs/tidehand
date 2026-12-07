import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isRemoteActionAllowed } from '../../../packages/remote-protocol/src/allowlist';
import { HostError, type Data } from '../../shared/host';
import { DESKTOP_REMOTE_CAPABILITIES } from '../desktop/remote-action-bridge';
import { redactText } from '../diagnostics/redact';
import { buildPresetPrincipalPolicy, createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import { inspectCloudAndLocalGuidance } from './cloud-guidance';
import { createColdStartProbe } from './cold-start-probe';
import { readConnectionEnvVars } from './env-vars';
import { createModels } from './index';
import { TABLE } from './routes';
import type { Connection, Model, Secrets } from './types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTestSecrets(): Secrets & { rawMap: Map<string, string> } {
  const rawMap = new Map<string, string>();
  return {
    rawMap,
    async isAvailable() {
      return true;
    },
    async get(id: string) {
      return rawMap.get(id);
    },
    async set(id: string, value: string) {
      rawMap.set(id, value);
    },
    async remove(id: string) {
      rawMap.delete(id);
    },
  };
}

describe('Phase 3 — Remote Device Code Sign-In (device-oauth-v1)', () => {
  it('gates all four device-oauth-v1 actions behind the capability allowlist and Owner-only ACL', () => {
    const actions = [
      'models.startRemoteDeviceOAuth',
      'models.oauthStatus',
      'models.cancelOAuth',
      'models.commitOAuthConnection',
    ] as const;

    const withoutCap = new Set<string>(['onboarding-v1']);
    const withCap = new Set<string>(['onboarding-v1', 'device-oauth-v1']);

    for (const action of actions) {
      assert.equal(isRemoteActionAllowed(action, withoutCap), false, `${action} must require device-oauth-v1`);
      assert.equal(isRemoteActionAllowed(action, withCap), true, `${action} must be allowed with device-oauth-v1`);
    }
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('onboarding-v1'), true);
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('device-oauth-v1'), true);

    const dir = makeTempDir('th-p3-acl-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const aclStore = createRemoteAclStore(store);
      const enforcer = createRemoteAclEnforcer({ store, aclStore });

      const ownerPolicy = buildPresetPrincipalPolicy('owner', 'owner', 'Owner', Date.now());
      const familyPolicy = buildPresetPrincipalPolicy('family', 'member:alice', 'Alice', Date.now());
      const viewerPolicy = buildPresetPrincipalPolicy('viewer', 'member:bob', 'Bob', Date.now());

      for (const action of actions) {
        const ownerDecision = enforcer.authorizeRpc(ownerPolicy, action, { presetId: 'github-copilot' });
        assert.equal(ownerDecision.allowed, true, `Owner must be allowed to call ${action}`);

        const familyDecision = enforcer.authorizeRpc(familyPolicy, action, { presetId: 'github-copilot' });
        assert.equal(familyDecision.allowed, false, `Family member must be denied ${action}`);

        const viewerDecision = enforcer.authorizeRpc(viewerPolicy, action, { presetId: 'github-copilot' });
        assert.equal(viewerDecision.allowed, false, `Viewer must be denied ${action}`);
      }
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('projects remote device-oauth results strictly to public status fields and strips all token data', () => {
    const polluted = {
      sessionId: 'sess-123',
      presetId: 'moonshot-kimi-code',
      flow: 'device-code',
      phase: 'device-code',
      verificationUrl: 'https://auth.kimi.com/device',
      userCode: 'ABCD-1234',
      expiresAt: 1_900_000_000_000,
      accountLabel: 'kimi-user',
      hasExistingPoolPeers: true,
      existingPoolName: 'Kimi Code',
      access_token: 'sk-secret-access-token',
      refresh_token: 'rt-secret-refresh-token',
      accessToken: 'gho_secret_token',
      tokenBlob: { access_token: 'nested-secret' },
      secret: 'do-not-leak',
      apiKey: 'sk-leak',
    };

    for (const action of ['models.startRemoteDeviceOAuth', 'models.oauthStatus']) {
      const projected = projectRemoteResult(action, polluted) as Record<string, unknown>;
      assert.equal(projected.sessionId, 'sess-123');
      assert.equal(projected.presetId, 'moonshot-kimi-code');
      assert.equal(projected.flow, 'device-code');
      assert.equal(projected.phase, 'device-code');
      assert.equal(projected.verificationUrl, 'https://auth.kimi.com/device');
      assert.equal(projected.userCode, 'ABCD-1234');
      assert.equal(projected.hasExistingPoolPeers, true);
      assert.equal(projected.existingPoolName, 'Kimi Code');
      assert.equal('access_token' in projected, false);
      assert.equal('refresh_token' in projected, false);
      assert.equal('accessToken' in projected, false);
      assert.equal('tokenBlob' in projected, false);
      assert.equal('secret' in projected, false);
      assert.equal('apiKey' in projected, false);
      assert.equal(JSON.stringify(projected).includes('sk-secret'), false);
    }
  });

  it('rejects browser PKCE/OIDC presets on startRemoteDeviceOAuth, suppresses desktop onAuthUrl, and commits encrypted token on host', async () => {
    const dir = makeTempDir('th-p3-remote-oauth-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeTestSecrets();
      const desktopAuthUrls: string[] = [];
      let pollStep = 0;

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/device/code')) {
          return new Response(
            JSON.stringify({
              device_code: 'dev-code-001',
              user_code: 'WXYZ-9876',
              verification_uri: 'https://github.com/login/device',
              expires_in: 600,
              interval: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/access_token')) {
          pollStep += 1;
          if (pollStep === 1) {
            return new Response(JSON.stringify({ error: 'authorization_pending' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              access_token: 'gho_remote_device_secret_token_999',
              token_type: 'bearer',
              scope: 'read:user',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/copilot_internal/v2/token')) {
          return new Response(
            JSON.stringify({
              token: 'copilot_session_remote_999;proxy-ep=proxy.individual.githubcopilot.com',
              expires_at: Math.floor((Date.now() + 30 * 60_000) / 1000),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ login: 'octocat-remote' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
        onAuthUrl: (url) => desktopAuthUrls.push(url),
        oauthOptions: {
          fetchImpl: mockFetch,
          sleep: (_ms, signal) =>
            new Promise((resolve, reject) => {
              if (signal.aborted) {
                reject(new HostError('MODEL_LOGIN_CANCELLED'));
                return;
              }
              const timer = setTimeout(resolve, 15);
              signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(new HostError('MODEL_LOGIN_CANCELLED'));
                },
                { once: true },
              );
            }),
        },
      });

      // Browser PKCE and OIDC presets must be rejected for remote mobile device-code flow.
      await assert.rejects(
        async () => {
          await models.handlers['models.startRemoteDeviceOAuth']!({ presetId: 'openrouter' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_FLOW_UNAVAILABLE',
      );
      await assert.rejects(
        async () => {
          await models.handlers['models.startRemoteDeviceOAuth']!({ presetId: 'xai-api' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_FLOW_UNAVAILABLE',
      );

      // RFC 8628 device-code preset succeeds without invoking desktop onAuthUrl.
      const started = (await models.handlers['models.startRemoteDeviceOAuth']!({
        presetId: 'github-copilot',
      })) as Data;
      assert.equal(started.presetId, 'github-copilot');
      assert.equal(started.flow, 'device-code');
      assert.equal(started.userCode, 'WXYZ-9876');
      assert.equal(started.verificationUrl, 'https://github.com/login/device');
      assert.equal(desktopAuthUrls.length, 0, 'Remote mobile device OAuth must NOT pop up browser on desktop');

      // Wait for polling to reach authorized phase.
      let status = started;
      const deadline = Date.now() + 3_000;
      while (status.phase !== 'authorized' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        status = (await models.handlers['models.oauthStatus']!({ sessionId: started.sessionId })) as Data;
      }
      assert.equal(status.phase, 'authorized');

      // Commit the authorized session on the Mac host.
      const committed = (await models.handlers['models.commitOAuthConnection']!({
        sessionId: started.sessionId,
        poolMode: 'pooled',
      })) as Data;
      assert.equal(committed.presetId, 'github-copilot');
      assert.equal(committed.authMode, 'oauth');
      assert.equal(committed.enabled, true);

      // Raw token must never appear in SQLite connection JSON; it must live strictly in Secrets.
      const rawConn = store.get<Connection>(TABLE.connection, String(committed.id));
      assert.ok(rawConn?.secretId);
      assert.equal(JSON.stringify(rawConn).includes('gho_remote_device_secret_token_999'), false);
      const storedSecret = await secrets.get(rawConn!.secretId!);
      assert.ok(storedSecret?.includes('gho_remote_device_secret_token_999'));

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 3 — Desktop Claude setup-token Long-Lived Unattended Guidance', () => {
  it('validates token format, encrypts CLAUDE_CODE_OAUTH_TOKEN in Secrets, redacts logs, and creates subscription connection', async () => {
    const dir = makeTempDir('th-p3-claude-token-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      const secrets = makeTestSecrets();
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'runtimes'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
      });

      // Short token or token with whitespace must fail validation.
      await assert.rejects(
        async () => {
          await models.handlers['models.connectClaudeSetupToken']!({ token: 'too-short' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      await assert.rejects(
        async () => {
          await models.handlers['models.connectClaudeSetupToken']!({ token: 'sk-ant-oat01-has space inside token' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );

      const setupToken = 'sk-ant-oat01-unattended-long-lived-token-9876543210';
      const created = (await models.handlers['models.connectClaudeSetupToken']!({
        token: `  ${setupToken}  `,
        poolMode: 'pooled',
      })) as Data;

      assert.equal(created.kind, 'claude');
      assert.equal(created.presetId, 'anthropic-api');
      assert.equal(created.authMode, 'subscription');
      assert.equal(created.authStatus, 'passed');
      assert.equal(created.accountLabel, 'setup-token (…3210)');
      assert.deepEqual(created.customEnvKeys, ['CLAUDE_CODE_OAUTH_TOKEN']);

      // Verify raw token is NOT in SQLite or public response, and IS encrypted in Secrets & resolved for Claude worker.
      assert.equal(JSON.stringify(created).includes(setupToken), false);
      const rawConn = store.get<Connection>(TABLE.connection, String(created.id));
      assert.ok(rawConn);
      assert.equal(
        rawConn?.accountFingerprint,
        undefined,
        'Must not pre-stamp synthetic fingerprint before runtime inspect',
      );
      assert.equal(JSON.stringify(rawConn).includes(setupToken), false);

      const resolvedEnv = await readConnectionEnvVars(secrets, rawConn!.id);
      assert.equal(resolvedEnv?.CLAUDE_CODE_OAUTH_TOKEN, setupToken);

      // Verify diagnostic redaction scrubs the token automatically.
      const redacted = redactText(`Worker failed with token ${setupToken}`);
      assert.equal(redacted.includes(setupToken), false);

      // Verify default Anthropic models were populated for immediate use.
      const modelsList = store.list<Model>(TABLE.model);
      assert.ok(
        modelsList.some((m) => m.connectionId === rawConn!.id && m.available),
        'Expected default Claude models to be populated',
      );

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 3 — Shared 30s Cold-Start Probe Cache & Invalidation', () => {
  it('shares cached local server probes between coldStartProbe.run() and inspectCloudAndLocalGuidance(), and invalidates cleanly', async () => {
    const dir = makeTempDir('th-p3-cache-');
    try {
      const store = openWorkspace(join(dir, 'workspace.sqlite'));
      let currentNow = 1_700_000_000_000;
      let ollamaProbeCalls = 0;

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('http://127.0.0.1:11434/api/tags')) {
          ollamaProbeCalls += 1;
          return new Response(
            JSON.stringify({
              models: [{ name: 'qwen3:8b' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.startsWith('http://127.0.0.1:11434/api/show')) {
          return new Response(JSON.stringify({ capabilities: ['tools'] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('ECONNREFUSED');
      };

      const probe = createColdStartProbe({
        store,
        runtimes: {},
        homeDir: dir,
        env: {},
        now: () => currentNow,
        fetchImpl: mockFetch,
        inspectDeepSeekHarness: async () => ({ available: false }),
      });

      // 1. Cold-start probe populates the 30s local server cache.
      const first = await probe.run({ language: 'zh-CN' });
      const callsAfterFirst = ollamaProbeCalls;
      assert.ok(callsAfterFirst >= 1, 'Expected initial local server probe');
      assert.ok(first.candidates.some((item) => item.id === 'local-server:ollama'));

      // 2. Cloud & local guidance immediately reuses the shared cache (zero extra HTTP probes).
      const guidance = await inspectCloudAndLocalGuidance(dir, {}, true, () => probe.getLocalServers());
      assert.equal(
        ollamaProbeCalls,
        callsAfterFirst,
        'Expected models.cloudGuidance to reuse 30s cached local server probe',
      );
      assert.equal(guidance.localServices.ollama.reachable, true);
      assert.equal(guidance.localServices.lmstudio.reachable, false);
      assert.equal(guidance.localServices.vllm.reachable, false);

      // 3. Explicit invalidation clears both probe result cache and local server cache.
      probe.invalidate();
      await inspectCloudAndLocalGuidance(dir, {}, true, () => probe.getLocalServers());
      const callsAfterInvalidate = ollamaProbeCalls;
      assert.ok(callsAfterInvalidate > callsAfterFirst, 'Expected fresh probe immediately after invalidate()');

      // 4. Advancing past 30s TTL triggers a fresh probe automatically.
      currentNow += 31_000;
      await probe.getLocalServers();
      assert.ok(ollamaProbeCalls > callsAfterInvalidate, 'Expected fresh probe after 30s TTL expiry');

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
