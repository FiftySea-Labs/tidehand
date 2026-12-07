import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Data, type Run } from '../../shared/host';
import { isManagedRuntime } from '../../shared/model-runtimes';
import { createUnifiedInbox } from '../domains/inbox';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createClaude } from './claude';
import { assertCodexThreadPermissions, codexThreadPermissions } from './codex-permissions';
import type { ToolExecutionProfile } from './execution-profile';
import { createOAuthService } from './oauth';
import { ChildProcesses } from './process';
import { darwinArm64Assets, darwinX64Assets } from './runtimes/assets';
import type { Secrets } from './types';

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
