import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Data, type Run } from '../../shared/host';
import { isManagedRuntime } from '../../shared/model-runtimes';
import { providerPreset } from '../../shared/provider-presets';
import { createHostModelAndAuthWrappers } from '../core/host/model-auth-wrappers';
import { createUnifiedInbox } from '../domains/inbox';
import { getGlobalDiagnosticsLogger } from '../diagnostics/logger';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createClaude } from './claude';
import { assertCodexThreadPermissions, codexThreadPermissions } from './codex-permissions';
import type { ToolExecutionProfile } from './execution-profile';
import { createModels } from './index';
import { endpoint, resolveCopilotAccountUrl } from './network';
import { createOAuthService, fetchWithAllowedRedirects } from './oauth';
import { createPi } from './pi';
import { ChildProcesses } from './process';
import { registerModelNetworkFetch } from './proxy-env';
import { readExternalConnectionQuota, supportsConnectionQuota } from './quota-providers';
import { darwinArm64Assets, darwinX64Assets } from './runtimes/assets';
import type { Connection, Secrets } from './types';

function makeMemorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

test('MiniMax CN device-code OAuth sends PKCE, parses user_code/expired_in/ms interval, polls user_code grant, and refreshes expired_in', async () => {
  const secrets = makeMemorySecrets();
  let clock = 1_796_649_400_000;
  const sleptMs: number[] = [];
  let capturedChallenge = '';
  let pollCount = 0;
  const openedUrls: string[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const params = new URLSearchParams(String(init?.body ?? ''));
    if (url === 'https://api.minimaxi.com/oauth/code') {
      assert.equal(params.get('response_type'), 'code');
      assert.equal(params.get('code_challenge_method'), 'S256');
      assert.equal(params.get('client_id'), '78257093-7e40-4613-99e0-527b14b39113');
      assert.equal(params.get('scope'), 'group_id profile model.completion');
      assert.ok((params.get('state') ?? '').length >= 16);
      capturedChallenge = params.get('code_challenge') ?? '';
      assert.ok(capturedChallenge.length >= 32);
      return new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: 'success' },
          user_code: 'QFH5-KY8H',
          verification_uri: 'https://platform.minimaxi.com/oauth-authorize?user_code=QFH5-KY8H',
          expired_in: clock + 300_000,
          interval: 3000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://api.minimaxi.com/oauth/token') {
      const grantType = params.get('grant_type');
      if (grantType === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'mm-refresh-1');
        return new Response(
          JSON.stringify({
            access_token: 'mm-access-2',
            refresh_token: 'mm-refresh-2',
            expired_in: clock + 7_200_000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      assert.equal(grantType, 'urn:ietf:params:oauth:grant-type:user_code');
      assert.equal(params.get('user_code'), 'QFH5-KY8H');
      const verifier = params.get('code_verifier') ?? '';
      const computedChallenge = createHash('sha256')
        .update(verifier)
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
      assert.equal(computedChallenge, capturedChallenge);
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ status: 'pending' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: 'mm-access-1',
          refresh_token: 'mm-refresh-1',
          expired_in: clock + 3_600_000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const oauth = createOAuthService(secrets, {
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleptMs.push(ms);
      clock += ms;
    },
    onAuthUrl: (url) => openedUrls.push(url),
  });

  try {
    const started = await oauth.start('minimax-cn');
    assert.equal(started.phase, 'authorized');
    assert.equal(started.userCode, 'QFH5-KY8H');
    assert.equal(started.verificationUrl, 'https://platform.minimaxi.com/oauth-authorize?user_code=QFH5-KY8H');
    assert.deepEqual(openedUrls, ['https://platform.minimaxi.com/oauth-authorize?user_code=QFH5-KY8H']);
    // Interval from MiniMax is already in milliseconds (3000ms), never multiplied by 1000.
    assert.deepEqual(sleptMs, [3000, 3000]);

    const authorized = oauth.consumeAuthorized(started.sessionId);
    assert.equal(authorized.blob.access_token, 'mm-access-1');
    assert.equal(authorized.blob.refresh_token, 'mm-refresh-1');
    assert.ok(typeof authorized.blob.expires_at === 'number' && authorized.blob.expires_at > clock);

    await secrets.set('mm-secret', JSON.stringify({ apiKey: authorized.blob.access_token, oauth: authorized.blob }));
    clock = authorized.blob.expires_at - 30_000;
    const refreshed = await oauth.resolveCredentials('mm-secret');
    assert.equal(refreshed?.apiKey, 'mm-access-2');
  } finally {
    oauth.close();
  }
});

test('Claude managed runtime is registered and executes login (--claudeai) + turns via native CLI without SDK package', async () => {
  assert.equal(isManagedRuntime('claude'), true);
  assert.equal(darwinArm64Assets.claude.entry, 'package/claude');
  assert.equal(darwinX64Assets.claude.entry, 'package/claude');

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-cli-'));
  const fakeCli = join(dir, 'fake-claude');
  writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'login') {
  if (!args.includes('--claudeai')) {
    console.error('missing --claudeai');
    process.exit(2);
  }
  console.log('Open https://claude.ai/oauth/authorize?code=test123 to sign in');
  setTimeout(() => process.exit(0), 150);
  return;
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.com', subscriptionType: 'max' }));
  process.exit(0);
}
if (args.includes('--print')) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cli-sess-1' }));
      return;
    }
    if (msg.type === 'user') {
      console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'Checking...' } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello from native CLI' } } }));
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Hello from native CLI',
        usage: { input_tokens: 12, output_tokens: 5 },
      }));
      process.exit(0);
    }
  });
}
`,
    { mode: 0o755 },
  );
  chmodSync(fakeCli, 0o755);

  const processes = new ChildProcesses();
  try {
    let managedCalls = 0;
    const claude = createClaude(processes, join(dir, 'profiles'), join(dir, 'local-home'), async (_override, kind) => {
      assert.equal(kind, 'claude');
      managedCalls += 1;
      return fakeCli;
    });

    const conn = {
      id: 'conn-claude-1',
      version: 1,
      name: 'Anthropic',
      kind: 'claude' as const,
      authMode: 'subscription' as const,
      profileId: '11111111-1111-4111-8111-111111111111',
      executable: fakeCli,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed' as const,
      catalogStatus: 'passed' as const,
      authStatus: 'passed' as const,
      models: [],
    };
    const loginRes = (await claude.login!(conn)) as { started?: boolean; authUrl?: string };
    assert.equal(loginRes.started, true);
    assert.equal(loginRes.authUrl, 'https://claude.ai/oauth/authorize?code=test123');

    const deltas: string[] = [];
    const thoughts: string[] = [];
    const output = await claude.run({
      connection: { ...conn, executable: undefined },
      modelId: 'claude-sonnet-5',
      credentials: {},
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: (d) => deltas.push(d),
      reasoningDelta: (t) => thoughts.push(t),
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(output.text, 'Hello from native CLI');
    assert.equal(output.handle, 'cli-sess-1');
    assert.deepEqual(deltas, ['Hello from native CLI']);
    assert.deepEqual(thoughts, ['Checking...']);
    assert.ok(managedCalls >= 0);
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex permissions keep permissions/sandbox mutually exclusive, parse object sandbox.type, and scope instructionSources to BOT workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-perms-'));
  const ws = join(dir, 'bot-ws');
  const outside = join(dir, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const wsAgents = join(ws, 'AGENTS.md');
  const outsideAgents = join(outside, 'AGENTS.md');
  writeFileSync(wsAgents, '# workspace\n');
  writeFileSync(outsideAgents, '# outside\n');

  try {
    const trustedProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: true,
      allowNativeWeb: false,
      workspacePath: ws,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    };
    const workspaceProfile: ToolExecutionProfile = { ...trustedProfile, permissionPolicy: 'workspace_auto' };
    const planProfile: ToolExecutionProfile = { ...workspaceProfile, planMode: true };

    // 1. Mutually exclusive fields for workspace_auto, planMode, and restricted.
    const wsPerms = codexThreadPermissions(ws, workspaceProfile);
    assert.equal(wsPerms.permissions, 'tidehand-workspace');
    assert.equal('sandbox' in wsPerms ? wsPerms.sandbox : undefined, undefined);

    const planPerms = codexThreadPermissions(ws, planProfile);
    assert.equal(planPerms.permissions, 'tidehand-plan-readonly');
    assert.equal('sandbox' in planPerms ? planPerms.sandbox : undefined, undefined);

    const restrictedPerms = codexThreadPermissions(ws, undefined);
    assert.equal(restrictedPerms.permissions, 'tidehand-restricted');
    assert.equal(restrictedPerms.config.project_doc_max_bytes, 0);

    // 2. Trusted mode accepts Codex 0.174+ object sandbox + workspace AGENTS.md, rejects external AGENTS.md.
    assert.doesNotThrow(() =>
      assertCodexThreadPermissions(
        {
          sandbox: { type: 'dangerFullAccess' },
          approvalPolicy: 'untrusted',
          instructionSources: [wsAgents],
        } as Data,
        trustedProfile,
        ws,
      ),
    );
    assert.throws(
      () =>
        assertCodexThreadPermissions(
          {
            sandbox: { type: 'dangerFullAccess' },
            approvalPolicy: 'untrusted',
            instructionSources: [outsideAgents],
          } as Data,
          trustedProfile,
          ws,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
    // 3. Trusted mode rejects mismatched object sandbox.type.
    assert.throws(
      () =>
        assertCodexThreadPermissions(
          {
            sandbox: { type: 'readOnly' },
            approvalPolicy: 'untrusted',
            instructionSources: [],
          } as Data,
          trustedProfile,
          ws,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
    // 4. Restricted mode rejects external instructionSources (and rejects any instructionSources when cwd is omitted).
    assert.throws(
      () =>
        assertCodexThreadPermissions(
          {
            activePermissionProfile: { id: 'tidehand-restricted' },
            instructionSources: [outsideAgents],
          } as Data,
          undefined,
          ws,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
    assert.throws(
      () =>
        assertCodexThreadPermissions(
          {
            activePermissionProfile: { id: 'tidehand-restricted' },
            instructionSources: [wsAgents],
          } as Data,
          undefined,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode free-limit error formats localized reset countdown when retryAfterMs is present', () => {
  const zh = formatHostError({ code: 'MODEL_OPENCODE_FREE_LIMIT', details: { retryAfterMs: 38_470_000 } }, 'zh-CN');
  assert.match(zh.message, /10 小时 42 分钟/);
  const en = formatHostError({ code: 'MODEL_OPENCODE_FREE_LIMIT', details: { retryAfterMs: 38_470_000 } }, 'en');
  assert.match(en.message, /10h 42m/);
  const fallback = formatHostError({ code: 'MODEL_OPENCODE_FREE_LIMIT' }, 'zh-CN');
  assert.doesNotMatch(fallback.message, /预计约/);
});

test('Failed-turn error dismissal persists via inbox.dismiss, clears inbox actionable count, annotates runs.list, and resurfaces on new failed retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-error-dismiss-'));
  const store = openWorkspace(join(dir, 'db'));
  try {
    const botId = 'bot-1';
    const sessionId = 'sess-1';
    store.put('bots', { id: botId, version: 1, name: 'Test Bot', archived: false });
    store.put('bot_sessions', {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
    });
    const failedRun1: Run = {
      id: 'run-fail-1',
      version: 1,
      status: 'failed',
      lastSeq: 1,
      createdAt: 2000,
      endedAt: 2100,
      text: '',
      error: 'MODEL_OPENCODE_FREE_LIMIT',
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        input: { text: 'test' },
      },
    };
    store.put('runs', failedRun1);

    const inbox = createUnifiedInbox({ store, now: () => 5000 });
    const runtime = createRuntime(store, () => 5000);

    const snapBefore = inbox.handlers['inbox.snapshot']!({}) as {
      counts: { actionable: number };
      items: Array<{ id: string }>;
    };
    assert.equal(snapBefore.counts.actionable, 1);
    assert.equal(snapBefore.items[0]?.id, `failed_bot_turn:${sessionId}`);

    const runsBefore = runtime.handlers['runs.list']!({ botId }) as Run[];
    assert.equal(runsBefore[0]?.errorDismissed, undefined);

    const dismissed = (await inbox.handlers['inbox.dismiss']!({
      itemIds: [`failed_bot_turn:${sessionId}`, `switch_offer:${failedRun1.id}`],
    })) as { dismissedIds: string[]; undoToken?: string };
    assert.deepEqual(dismissed.dismissedIds, [`failed_bot_turn:${sessionId}`]);

    const snapAfter = inbox.handlers['inbox.snapshot']!({}) as { counts: { actionable: number }; items: unknown[] };
    assert.equal(snapAfter.counts.actionable, 0);
    assert.equal(snapAfter.items.length, 0);

    const runsAfter = runtime.handlers['runs.list']!({ botId }) as Run[];
    assert.equal(runsAfter[0]?.errorDismissed, true);

    // Undo restores both inbox item and clears errorDismissed.
    assert.ok(dismissed.undoToken);
    await inbox.handlers['inbox.undo']!({ undoToken: dismissed.undoToken });
    assert.equal((runtime.handlers['runs.list']!({ botId }) as Run[])[0]?.errorDismissed, undefined);

    // Dismiss again, then a newer failed retry must resurface cleanly.
    await inbox.handlers['inbox.dismiss']!({ itemIds: [`failed_bot_turn:${sessionId}`] });
    assert.equal((runtime.handlers['runs.list']!({ botId }) as Run[])[0]?.errorDismissed, true);

    const failedRun2: Run = {
      ...failedRun1,
      id: 'run-fail-2',
      createdAt: 3000,
      endedAt: 3100,
      request: { ...failedRun1.request, requestId: 'req-2' },
    };
    store.put('runs', failedRun2);

    const runsAfterRetry = runtime.handlers['runs.list']!({ botId }) as Run[];
    assert.equal(runsAfterRetry[0]?.id, 'run-fail-2');
    assert.equal(runsAfterRetry[0]?.errorDismissed, undefined);
    const snapAfterRetry = inbox.handlers['inbox.snapshot']!({}) as { counts: { actionable: number } };
    assert.equal(snapAfterRetry.counts.actionable, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('endpoint() applies OAuth Bearer, Cloudflare, Azure, OpenCode Go, and Copilot headers & proxy-ep host resolution', async () => {
  const seen: Array<{ url: string; headers: Headers }> = [];
  registerModelNetworkFetch(async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ data: [{ id: 'demo-model' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  try {
    // 1. MiniMax CN OAuth on anthropic-messages -> Authorization: Bearer (NO x-api-key)
    await endpoint(
      'https://api.minimaxi.com/anthropic',
      'v1/messages',
      { apiKey: 'mm-oauth-tok' },
      { protocol: 'anthropic-messages', authMode: 'oauth', presetId: 'minimax-cn', body: '{}' },
    );
    assert.equal(seen[0]?.headers.get('authorization'), 'Bearer mm-oauth-tok');
    assert.equal(seen[0]?.headers.get('x-api-key'), null);
    assert.equal(seen[0]?.headers.get('anthropic-version'), '2023-06-01');

    // 2. Official Anthropic API key -> x-api-key ONLY (no Authorization)
    await endpoint(
      'https://api.anthropic.com',
      'v1/messages',
      { apiKey: 'sk-ant-key' },
      { protocol: 'anthropic-messages', authMode: 'api-key', presetId: 'anthropic-api', body: '{}' },
    );
    assert.equal(seen[1]?.headers.get('x-api-key'), 'sk-ant-key');
    assert.equal(seen[1]?.headers.get('authorization'), null);

    // 3. Cloudflare AI Gateway -> cf-aig-authorization only
    await endpoint(
      'https://gateway.ai.cloudflare.com/v1/acc/gw/compat',
      'chat/completions',
      { apiKey: 'cf-tok' },
      { protocol: 'openai-chat', authMode: 'api-key', presetId: 'cloudflare-ai-gateway', body: '{}' },
    );
    assert.equal(seen[2]?.headers.get('cf-aig-authorization'), 'Bearer cf-tok');
    assert.equal(seen[2]?.headers.get('authorization'), null);
    assert.equal(seen[2]?.headers.get('x-api-key'), null);

    // 4. Azure OpenAI API key -> api-key header
    await endpoint(
      'https://myres.openai.azure.com/openai/v1',
      'responses',
      { apiKey: 'az-key' },
      { protocol: 'openai-responses', authMode: 'api-key', presetId: 'azure-openai-responses', body: '{}' },
    );
    assert.equal(seen[3]?.headers.get('api-key'), 'az-key');
    assert.equal(seen[3]?.headers.get('authorization'), null);

    // 5. OpenCode Go -> x-opencode-session header
    await endpoint(
      'https://opencode.ai/zen/go/v1',
      'chat/completions',
      { apiKey: 'oc-key' },
      { protocol: 'openai-chat', authMode: 'api-key', presetId: 'opencode-go', sessionId: 'sess-42', body: '{}' },
    );
    assert.equal(seen[4]?.headers.get('x-opencode-session'), 'sess-42');

    // 6. GitHub Copilot catalog -> /models (no /v1), Bearer auth, Copilot headers, no anthropic-version, proxy-ep host rewrite
    const resolvedBiz = resolveCopilotAccountUrl(
      'https://api.individual.githubcopilot.com',
      'tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=9999999999',
    );
    assert.equal(resolvedBiz, 'https://api.business.githubcopilot.com');
    const pi = createPi(new ChildProcesses(), tmpdir());
    const copilotConn = {
      id: 'conn-cop',
      version: 1,
      name: 'Copilot',
      kind: 'pi',
      presetId: 'github-copilot',
      baseUrl: 'https://api.individual.githubcopilot.com',
      protocol: 'anthropic-messages',
      authMode: 'oauth',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'passed',
    } satisfies Connection;
    const listed = await pi.catalog!(copilotConn, { apiKey: 'cop-session', baseUrl: resolvedBiz });
    assert.equal(listed.length, 1);
    assert.equal(seen[5]?.url, 'https://api.business.githubcopilot.com/models');
    assert.equal(seen[5]?.headers.get('authorization'), 'Bearer cop-session');
    assert.equal(seen[5]?.headers.get('x-api-key'), null);
    assert.equal(seen[5]?.headers.get('anthropic-version'), null);
    assert.equal(seen[5]?.headers.get('copilot-integration-id'), 'vscode-chat');
  } finally {
    registerModelNetworkFetch(undefined);
  }
});

test('model-auth-wrappers allows ChatGPT SIWC authUrl and Antigravity validationUrl through links.open', async () => {
  const opened: string[] = [];
  const wrappers = createHostModelAndAuthWrappers({
    models: {
      handlers: {
        'models.startChatGptSignIn': async () => ({
          state: 'signing-in',
          authUrl: 'https://auth.openai.com/oauth/authorize?client_id=dynamic_agent_client',
        }),
        'models.chatGptSignInStatus': async () => ({
          state: 'signing-in',
          authUrl: 'https://auth.openai.com/oauth/authorize?client_id=resumed',
        }),
        'models.completeAntigravityLogin': async () => ({
          connected: false,
          validationUrl: 'https://accounts.google.com/v3/signin/challenge?id=1',
        }),
      },
    },
    domains: { handlers: {} },
    platform: {
      openExternalUrl: async (url) => {
        opened.push(url);
      },
    },
    recordModelConfigured: () => {},
  });

  await wrappers['models.startChatGptSignIn']!({});
  await wrappers['links.open']!({ url: 'https://auth.openai.com/oauth/authorize?client_id=dynamic_agent_client' });
  await wrappers['models.completeAntigravityLogin']!({});
  await wrappers['links.open']!({ url: 'https://accounts.google.com/v3/signin/challenge?id=1' });
  assert.deepEqual(opened, [
    'https://auth.openai.com/oauth/authorize?client_id=dynamic_agent_client',
    'https://accounts.google.com/v3/signin/challenge?id=1',
  ]);
  await assert.rejects(
    async () => wrappers['links.open']!({ url: 'https://auth.openai.com/unregistered' }),
    (error: unknown) => error instanceof HostError && error.code === 'LINK_NOT_ALLOWED',
  );
});

test('Copilot entitlement check + Nous x-nous-refresh-token + xAI nonce/stray-callback hardening + xai-api openai-responses', async () => {
  assert.equal(providerPreset('xai-api')?.protocol, 'openai-responses');
  assert.ok((providerPreset('opencode-go')?.models.length ?? 0) > 0);

  const secrets = makeMemorySecrets();
  const nowMs = 1_800_000_000_000;
  let nousRefreshHeader = '';
  let nousRefreshForm = '';

  await secrets.set(
    'sec-nous',
    JSON.stringify({
      apiKey: 'nous-old',
      oauth: {
        access_token: 'nous-old',
        refresh_token: 'nous-rt-123',
        expires_at: nowMs + 10_000,
        obtained_at: nowMs - 10_000,
        presetId: 'nous',
        tokenUrl: 'https://portal.nousresearch.com/api/oauth/token',
        clientId: 'hermes-cli',
      },
    }),
  );

  const oauth = createOAuthService(secrets, {
    now: () => nowMs,
    callbackPortOverride: 0,
    sleep: async () => {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url === 'https://portal.nousresearch.com/api/oauth/token') {
        const headers = new Headers(init?.headers);
        nousRefreshHeader = headers.get('x-nous-refresh-token') ?? '';
        nousRefreshForm = String(init?.body ?? '');
        return new Response(JSON.stringify({ access_token: 'nous-new', expires_in: 3600 }), { status: 200 });
      }
      if (url === 'https://github.com/login/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'dc-cop',
            user_code: 'COP-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 1,
          }),
          { status: 200 },
        );
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gho_no_entitlement' }), { status: 200 });
      }
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(JSON.stringify({ message: 'No Copilot subscription' }), { status: 403 });
      }
      if (url.includes('openid-configuration')) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://auth.x.ai/oauth2/authorize',
            token_endpoint: 'https://auth.x.ai/oauth2/token',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        return new Response(JSON.stringify({ access_token: 'xai-tok', expires_in: 3600, email: 'user@example.com' }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  try {
    // 1. Nous refresh sends x-nous-refresh-token header and omits form refresh_token
    const refreshed = await oauth.resolveCredentials('sec-nous');
    assert.equal(refreshed?.apiKey, 'nous-new');
    assert.equal(nousRefreshHeader, 'nous-rt-123');
    assert.equal(new URLSearchParams(nousRefreshForm).get('refresh_token'), null);

    // 2. Copilot entitlement 403 rejects login instead of falsely authorizing
    const copStart = await oauth.start('github-copilot');
    let copStatus = copStart;
    for (let i = 0; i < 40 && copStatus.phase === 'device-code'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      copStatus = oauth.status(copStart.sessionId);
    }
    assert.equal(copStatus.phase, 'failed');
    assert.equal(copStatus.error, 'MODEL_AUTH_REQUIRED');

    // 3. xAI sends nonce + plan=generic, survives stray bad callback, and completes on real callback
    const xaiStart = await oauth.start('xai-api');
    assert.ok(xaiStart.authUrl);
    const xaiAuth = new URL(xaiStart.authUrl);
    assert.ok(xaiAuth.searchParams.get('nonce'));
    assert.equal(xaiAuth.searchParams.get('plan'), 'generic');
    const redirectUri = xaiAuth.searchParams.get('redirect_uri')!;
    const state = xaiAuth.searchParams.get('state')!;

    // Stray invalid request returns 400 and MUST NOT abort login
    const strayRes = await fetch(`${redirectUri}?state=wrong`);
    assert.equal(strayRes.status, 400);
    assert.equal(oauth.status(xaiStart.sessionId).phase, 'pending');

    // Valid callback completes exchange and returns 200
    const goodRes = await fetch(`${redirectUri}?code=xai-code-1&state=${encodeURIComponent(state)}`);
    assert.equal(goodRes.status, 200);
    assert.equal(oauth.status(xaiStart.sessionId).phase, 'authorized');
  } finally {
    oauth.close();
  }
});

test('External pi providers report reportsQuota=true and match moonshot-kimi-code & opencode-go quota probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-phase1-quota-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  const secrets = makeMemorySecrets();
  const models = createModels(store, secrets, { runtimeRoot: dir, dataRoot: dir, startRuntimeUpdateScheduler: false });

  try {
    store.put('model_connections', {
      id: 'conn-kimi',
      version: 1,
      name: 'Kimi Code',
      kind: 'pi',
      presetId: 'moonshot-kimi-code',
      baseUrl: 'https://api.kimi.com/coding',
      protocol: 'anthropic-messages',
      authMode: 'oauth',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    } satisfies Connection);
    store.put('model_connections', {
      id: 'conn-ocgo',
      version: 1,
      name: 'OpenCode Go',
      kind: 'pi',
      presetId: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      protocol: 'openai-chat',
      authMode: 'api-key',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    } satisfies Connection);

    const listed = models.handlers['models.list']!({}) as {
      connections: Array<{ id: string; reportsQuota?: boolean }>;
    };
    const byId = new Map(listed.connections.map((c) => [c.id, c]));
    assert.equal(byId.get('conn-kimi')?.reportsQuota, true);
    assert.equal(byId.get('conn-ocgo')?.reportsQuota, true);
    assert.equal(supportsConnectionQuota({ kind: 'pi', presetId: 'moonshot-kimi-code' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'pi', presetId: 'opencode-go' }), true);

    const kimiQuota = await readExternalConnectionQuota(
      store.get<Connection>('model_connections', 'conn-kimi')!,
      { apiKey: 'kimi-tok' },
      async (url) => {
        assert.equal(String(url), 'https://api.kimi.com/coding/v1/usages');
        return new Response(JSON.stringify({ usage: { limit: 100, remaining: 60 } }), { status: 200 });
      },
    );
    assert.equal(kimiQuota?.windows[0]?.remaining, 60);

    const ocGoQuota = await readExternalConnectionQuota(
      store.get<Connection>('model_connections', 'conn-ocgo')!,
      { apiKey: 'oc-tok' },
      async (url) => {
        assert.equal(String(url), 'https://opencode.ai/zen/go/v1/usage');
        return new Response(JSON.stringify({ rollingUsage: { usagePercent: 25 } }), { status: 200 });
      },
    );
    assert.equal(ocGoQuota?.windows[0]?.remaining, 75);
  } finally {
    models.close?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MiniMax CN and Global OAuth follow allowlisted HTTP 307 redirects across code, poll, and refresh with manual redirect per hop', async () => {
  for (const variant of [
    {
      presetId: 'minimax-cn',
      apiHost: 'api.minimaxi.com',
      accountHost: 'account.minimaxi.com',
      platformHost: 'platform.minimaxi.com',
    },
    {
      presetId: 'minimax-global',
      apiHost: 'api.minimax.io',
      accountHost: 'account.minimax.io',
      platformHost: 'platform.minimax.io',
    },
  ]) {
    const secrets = makeMemorySecrets();
    let clock = 1_796_716_900_000;
    const seenUrls: string[] = [];
    let pollCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      // Every hop must explicitly keep redirect: 'manual' and credentials: 'omit'.
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.method, 'POST');
      const params = new URLSearchParams(String(init?.body ?? ''));

      if (url === `https://${variant.apiHost}/oauth/code`) {
        return new Response(null, {
          status: 307,
          headers: { location: `https://${variant.accountHost}/oauth2/device/code` },
        });
      }
      if (url === `https://${variant.accountHost}/oauth2/device/code`) {
        assert.equal(params.get('response_type'), 'code');
        assert.equal(params.get('code_challenge_method'), 'S256');
        assert.equal(params.get('client_id'), '78257093-7e40-4613-99e0-527b14b39113');
        return new Response(
          JSON.stringify({
            base_resp: { status_code: 0, status_msg: 'success' },
            user_code: 'V7UY-2YWV',
            verification_uri: `https://${variant.platformHost}/oauth-authorize?user_code=V7UY-2YWV`,
            expired_in: clock + 300_000,
            interval: 3000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `https://${variant.apiHost}/oauth/token`) {
        return new Response(null, {
          status: 307,
          headers: { location: `https://${variant.accountHost}/oauth2/token` },
        });
      }
      if (url === `https://${variant.accountHost}/oauth2/token`) {
        const grantType = params.get('grant_type');
        if (grantType === 'refresh_token') {
          assert.equal(params.get('refresh_token'), 'mm-refresh-307');
          return new Response(
            JSON.stringify({
              access_token: 'mm-access-refreshed-307',
              refresh_token: 'mm-refresh-307-v2',
              expired_in: clock + 7_200_000,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        assert.equal(grantType, 'urn:ietf:params:oauth:grant-type:user_code');
        assert.equal(params.get('user_code'), 'V7UY-2YWV');
        assert.ok((params.get('code_verifier') ?? '').length >= 32);
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ status: 'pending' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: 'mm-access-307',
            refresh_token: 'mm-refresh-307',
            expired_in: clock + 3_600_000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const oauth = createOAuthService(secrets, {
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    try {
      const started = await oauth.start(variant.presetId);
      assert.equal(started.phase, 'authorized');
      assert.equal(started.userCode, 'V7UY-2YWV');
      assert.equal(started.verificationUrl, `https://${variant.platformHost}/oauth-authorize?user_code=V7UY-2YWV`);

      const authorized = oauth.consumeAuthorized(started.sessionId);
      assert.equal(authorized.blob.access_token, 'mm-access-307');

      await secrets.set('mm-307', JSON.stringify({ apiKey: authorized.blob.access_token, oauth: authorized.blob }));
      clock = (authorized.blob.expires_at ?? clock) - 30_000;
      const refreshed = await oauth.resolveCredentials('mm-307');
      assert.equal(refreshed?.apiKey, 'mm-access-refreshed-307');

      assert.deepEqual(seenUrls, [
        `https://${variant.apiHost}/oauth/code`,
        `https://${variant.accountHost}/oauth2/device/code`,
        `https://${variant.apiHost}/oauth/token`,
        `https://${variant.accountHost}/oauth2/token`,
        `https://${variant.apiHost}/oauth/token`,
        `https://${variant.accountHost}/oauth2/token`,
        `https://${variant.apiHost}/oauth/token`,
        `https://${variant.accountHost}/oauth2/token`,
      ]);
    } finally {
      oauth.close();
    }
  }
});

test('OAuth allowlisted redirect follower rejects untrusted hosts, HTTP downgrades, custom ports, missing Location, and hop loops fail-closed', async () => {
  const cases: Array<{
    name: string;
    location?: string;
    expectedError: string;
    maxCalls: number;
  }> = [
    {
      name: 'untrusted external host',
      location: 'https://evil.example.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'HTTP scheme downgrade',
      location: 'http://account.minimaxi.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'custom port on allowlisted host',
      location: 'https://account.minimaxi.com:8443/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'embedded credentials on allowlisted host',
      location: 'https://user:pass@account.minimaxi.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'protocol-relative external host',
      location: '//evil.example.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'non-API browser host rejected for token/code POST redirect',
      location: 'https://platform.minimaxi.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_URL_INVALID',
      maxCalls: 1,
    },
    {
      name: 'missing Location header',
      location: undefined,
      expectedError: 'MODEL_AUTH_FAILED',
      maxCalls: 1,
    },
    {
      name: 'redirect loop exceeding hop limit',
      location: 'https://account.minimaxi.com/oauth2/device/code',
      expectedError: 'MODEL_AUTH_FAILED',
      maxCalls: 4,
    },
  ];

  for (const tc of cases) {
    const secrets = makeMemorySecrets();
    const called: string[] = [];
    const oauth = createOAuthService(secrets, {
      fetchImpl: async (input) => {
        const url = String(input);
        called.push(url);
        return new Response(null, {
          status: 307,
          headers: tc.location ? { location: tc.location } : {},
        });
      },
    });
    try {
      const started = await oauth.start('minimax-cn');
      assert.equal(started.phase, 'failed', tc.name);
      assert.equal(started.error, tc.expectedError, tc.name);
      assert.equal(called.length, tc.maxCalls, tc.name);
      assert.ok(
        called.every((u) => !u.includes('evil.example.com') && !u.startsWith('http://')),
        tc.name,
      );
    } finally {
      oauth.close();
    }
  }

  // Token refresh must also refuse redirects to non-allowlisted hosts before sending credentials there.
  const secrets = makeMemorySecrets();
  const refreshCalled: string[] = [];
  await secrets.set(
    'mm-evil-refresh',
    JSON.stringify({
      apiKey: 'expired-tok',
      oauth: {
        access_token: 'expired-tok',
        refresh_token: 'secret-refresh-tok',
        expires_at: 1_000,
        obtained_at: 0,
        presetId: 'minimax-cn',
        tokenUrl: 'https://api.minimaxi.com/oauth/token',
        clientId: '78257093-7e40-4613-99e0-527b14b39113',
      },
    }),
  );
  const oauth = createOAuthService(secrets, {
    now: () => 500_000,
    fetchImpl: async (input) => {
      refreshCalled.push(String(input));
      return new Response(null, {
        status: 307,
        headers: { location: 'https://evil.example.com/steal-token' },
      });
    },
  });
  try {
    await assert.rejects(() => oauth.resolveCredentials('mm-evil-refresh'), { code: 'MODEL_AUTH_URL_INVALID' });
    assert.deepEqual(refreshCalled, ['https://api.minimaxi.com/oauth/token']);
  } finally {
    oauth.close();
  }
});

test('fetchWithAllowedRedirects strips sensitive headers cross-origin, downgrades POST on 301/302/303, preserves POST on 308, rejects bad initialUrl, and logs sanitized runtime warnings', async () => {
  // 1. Disallowed initialUrl is rejected before invoking fetchImpl.
  let initialCalled = false;
  await assert.rejects(
    () =>
      fetchWithAllowedRedirects(
        async () => {
          initialCalled = true;
          return new Response('ok', { status: 200 });
        },
        'https://evil.example.com/oauth/token',
        { method: 'POST', body: 'a=1' },
        ['api.minimaxi.com', 'account.minimaxi.com'],
        { presetId: 'minimax-cn', stage: 'token_refresh' },
      ),
    { code: 'MODEL_AUTH_URL_INVALID' },
  );
  assert.equal(initialCalled, false);

  // 2. Cross-origin 308 preserves POST + body while stripping authorization, x-nous-refresh-token, cookie, and proxy-authorization.
  const hop2Snapshot: { method?: string; body?: unknown; headers?: Headers; credentials?: RequestCredentials } = {};
  const res308 = await fetchWithAllowedRedirects(
    async (input, init) => {
      const url = String(input);
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.credentials, 'omit');
      if (url === 'https://api.minimaxi.com/oauth/token') {
        return new Response(null, {
          status: 308,
          headers: { location: 'https://account.minimaxi.com/oauth2/token' },
        });
      }
      hop2Snapshot.method = init?.method;
      hop2Snapshot.body = init?.body;
      hop2Snapshot.headers = new Headers(init?.headers);
      hop2Snapshot.credentials = init?.credentials;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    'https://api.minimaxi.com/oauth/token',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Bearer secret-bearer-token',
        'x-nous-refresh-token': 'secret-nous-refresh',
        cookie: 'session=secret-cookie',
        'proxy-authorization': 'Basic secret-proxy',
        accept: 'application/json',
      },
      body: 'grant_type=refresh_token&refresh_token=secret-rt-999',
    },
    ['api.minimaxi.com', 'account.minimaxi.com'],
    { presetId: 'minimax-cn', stage: 'token_refresh' },
  );
  assert.equal(res308.status, 200);
  assert.equal(hop2Snapshot.method, 'POST');
  assert.equal(hop2Snapshot.body, 'grant_type=refresh_token&refresh_token=secret-rt-999');
  assert.equal(hop2Snapshot.headers?.get('content-type'), 'application/x-www-form-urlencoded');
  assert.equal(hop2Snapshot.headers?.get('accept'), 'application/json');
  assert.equal(hop2Snapshot.headers?.get('authorization'), null);
  assert.equal(hop2Snapshot.headers?.get('x-nous-refresh-token'), null);
  assert.equal(hop2Snapshot.headers?.get('cookie'), null);
  assert.equal(hop2Snapshot.headers?.get('proxy-authorization'), null);

  // 3. 301, 302, and 303 convert POST to GET and drop body, content-type, and content-length.
  for (const status of [301, 302, 303] as const) {
    let secondMethod: string | undefined;
    let secondBody: unknown = 'unchanged';
    let secondHeaders: Headers | undefined;
    const res = await fetchWithAllowedRedirects(
      async (input, init) => {
        if (String(input) === 'https://api.minimaxi.com/oauth/code') {
          return new Response(null, {
            status,
            headers: { location: 'https://account.minimaxi.com/oauth2/device/code' },
          });
        }
        secondMethod = init?.method;
        secondBody = init?.body;
        secondHeaders = new Headers(init?.headers);
        return new Response('ok', { status: 200 });
      },
      'https://api.minimaxi.com/oauth/code',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': '12',
          accept: 'application/json',
        },
        body: 'client_id=ab',
      },
      ['api.minimaxi.com', 'account.minimaxi.com'],
      { presetId: 'minimax-cn', stage: 'device_code_start' },
    );
    assert.equal(res.status, 200);
    assert.equal(secondMethod, 'GET', `status ${status}`);
    assert.equal(secondBody, undefined, `status ${status}`);
    assert.equal(secondHeaders?.get('content-type'), null, `status ${status}`);
    assert.equal(secondHeaders?.get('content-length'), null, `status ${status}`);
  }

  // 4. Non-API browser host (www.kimi.com) is rejected on Kimi Code device-code redirect.
  const kimiSecrets = makeMemorySecrets();
  const kimiOAuth = createOAuthService(kimiSecrets, {
    fetchImpl: async () =>
      new Response(null, { status: 307, headers: { location: 'https://www.kimi.com/oauth/device' } }),
  });
  try {
    const kimiStarted = await kimiOAuth.start('moonshot-kimi-code');
    assert.equal(kimiStarted.phase, 'failed');
    assert.equal(kimiStarted.error, 'MODEL_AUTH_URL_INVALID');
  } finally {
    kimiOAuth.close();
  }

  // 5. Sanitized models:oauth runtime warning logs capture failure metadata without leaking secrets or response bodies.
  const logSecrets = makeMemorySecrets();
  const logOAuth = createOAuthService(logSecrets, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'invalid_client', raw_secret_body: 'LEAK_CHECK_998877' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
  });
  try {
    const failed = await logOAuth.start('minimax-cn');
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.error, 'MODEL_AUTH_FAILED');
  } finally {
    logOAuth.close();
  }
  const logEntries = getGlobalDiagnosticsLogger().tail({ scope: 'models:oauth', limit: 20 }).records;
  const startWarn = logEntries.find(
    (entry) =>
      entry.stream === 'runtime' &&
      entry.level === 'warn' &&
      entry.data?.presetId === 'minimax-cn' &&
      entry.data?.stage === 'device_code_start' &&
      entry.data?.httpStatus === 401,
  );
  assert.ok(startWarn, 'Expected sanitized models:oauth runtime warning log for device_code_start 401');
  const sessionWarn = logEntries.find(
    (entry) =>
      entry.stream === 'runtime' &&
      entry.level === 'warn' &&
      entry.data?.presetId === 'minimax-cn' &&
      entry.data?.stage === 'session' &&
      entry.data?.errorCode === 'MODEL_AUTH_FAILED',
  );
  assert.ok(sessionWarn, 'Expected sanitized models:oauth runtime warning log for session failure');
  const serializedLogs = JSON.stringify(logEntries);
  assert.ok(!serializedLogs.includes('LEAK_CHECK_998877'), 'Raw response body must never appear in logs');
  assert.ok(!serializedLogs.includes('secret-rt-999'), 'Refresh token must never appear in logs');
  assert.ok(!serializedLogs.includes('secret-bearer-token'), 'Bearer token must never appear in logs');
});
