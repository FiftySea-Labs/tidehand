import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createCoreSettings } from '../core/settings';
import { createAuxiliaryPermissionReviewer } from '../models/auto-permission-reviewer';
import type { Kind, Runtime, Secrets } from '../models/types';
import type { AutoReviewDecision, PermissionAutoReviewer } from '../policy/auto-review-contract';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalService } from './approval-service';

function makeExecution(run: Run, askImpl: Execution['ask']): Execution {
  return {
    run,
    prepared: { messages: [], tools: [], sessionMode: 'new_owned' },
    signal: new AbortController().signal,
    attempt: () => 'attempt-1',
    delta: () => {},
    phase: () => {},
    callTool: async () => ({ ok: true, result: {} }),
    ask: askImpl,
  };
}

function makeBotRun(overrides: Partial<Run['request']> = {}): Run {
  const now = Date.now();
  return {
    id: 'run-auto-review-1',
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Check my 3D printer status' },
      ...overrides,
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
  };
}

test('Stage 2 AI Auto-Review: opt-in gating, allow/block/fallback, caching, and post-review TOCTOU guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-auto-review-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      name: 'Printer Bot',
      permissionPolicy: 'workspace_auto',
      workspacePath: dir,
      version: 1,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-1',
      botId: 'bot-1',
      title: 'Printer Check',
      createdAt: 1,
      updatedAt: 1,
    });
    store.put(STORE_TABLES.messages, {
      id: 'msg-1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 1,
      role: 'user',
      text: 'Check my 3D printer status via the installed printer skill',
      createdAt: 1,
    });

    let reviewCalls = 0;
    let nextDecision: AutoReviewDecision = { verdict: 'allow' };
    let onReviewStart: (() => void) | undefined;
    const reviewer: PermissionAutoReviewer = async () => {
      reviewCalls += 1;
      onReviewStart?.();
      return nextDecision;
    };

    const askedPayloads: Data[] = [];
    const askImpl: Execution['ask'] = async (_kind, details) => {
      askedPayloads.push(details);
      return { decision: 'allow' };
    };

    const service = createApprovalService({
      store,
      mcp: { find: () => undefined },
      dataRoot: dir,
      getPermissionAutoReviewer: () => reviewer,
      resolveRunPolicy: () => undefined,
      enforceLive: () => {},
    });

    const exec = makeExecution(makeBotRun(), askImpl);

    // 1. Default OFF: skips reviewer, prompts human directly
    await service.approve(exec, 'run_shell', { command: 'python3 scripts/bambu.py status' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    assert.equal(reviewCalls, 0);
    assert.equal(askedPayloads.length, 1);

    // 2. Enable opt-in toggle -> allow verdict auto-approves without prompting human, and caches repeat call
    store.put(STORE_TABLES.settings, {
      id: 'desktop',
      version: 1,
      behavior: { aiAutoReviewEnabled: true },
    });
    await service.approve(exec, 'run_shell', { command: 'python3 scripts/bambu.py status' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    assert.equal(reviewCalls, 1);
    assert.equal(askedPayloads.length, 1);

    // Identical call hits session auto-review cache (still 1 reviewer call)
    await service.approve(exec, 'run_shell', { command: 'python3 scripts/bambu.py status' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    assert.equal(reviewCalls, 1);

    // 3. New user message invalidates intentHash -> re-evaluates
    store.put(STORE_TABLES.messages, {
      id: 'msg-2',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 2,
      role: 'user',
      text: 'Do not run any scripts now.',
      createdAt: 2,
    });
    nextDecision = { verdict: 'block', risk: 'high', reason: 'Owner prohibited running scripts.' };
    const nativeBlocked = await service.approveNativeTool(exec, {
      type: 'tool_approval',
      toolName: 'run_command',
      input: { command: 'python3 scripts/bambu.py status' },
      riskLevel: 'medium',
    });
    assert.equal(reviewCalls, 2);
    assert.equal(nativeBlocked.decision, 'deny');
    assert.equal(nativeBlocked.source, 'policy');
    assert.equal(nativeBlocked.autoReviewed, true);

    await assert.rejects(
      () =>
        service.approve(exec, 'run_shell', { command: 'python3 scripts/bambu.py status' }, undefined, {
          approvalType: 'controlled_shell',
          riskLevel: 'medium',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );

    // 4. High-risk / credential prompt-each-time NEVER invokes reviewer
    nextDecision = { verdict: 'allow' };
    const callsBeforeHighRisk = reviewCalls;
    await service.approve(exec, 'run_shell', { command: 'printenv' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'high',
      sensitiveReason: 'ENV_DUMP_CONFIRM',
    });
    assert.equal(reviewCalls, callsBeforeHighRisk);
    assert.equal(askedPayloads.length, 2);

    // 5. Unavailable fallback (no_available_model / quota_exhausted) surfaces localized reason on human approval card
    nextDecision = { verdict: 'ask', unavailable: true, unavailableReason: 'no_available_model' };
    await service.approve(exec, 'run_shell', { command: 'npm install foo' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    const noModelPresentation = askedPayloads.at(-1)?.presentation as {
      risk?: { reasons?: Array<{ key: string }> };
    };
    assert.ok(noModelPresentation?.risk?.reasons?.some((r) => r.key === 'attention.reason.autoReviewNoModel'));

    nextDecision = { verdict: 'ask', unavailable: true, unavailableReason: 'quota_exhausted' };
    await service.approve(exec, 'run_shell', { command: 'npm install bar' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    const quotaPresentation = askedPayloads.at(-1)?.presentation as {
      risk?: { reasons?: Array<{ key: string }> };
    };
    assert.ok(quotaPresentation?.risk?.reasons?.some((r) => r.key === 'attention.reason.autoReviewQuotaExhausted'));

    // 6. Mid-review TOCTOU: if user sends a new message while review is in-flight, discard `allow` and ask human
    nextDecision = { verdict: 'allow' };
    const asksBeforeToctou = askedPayloads.length;
    onReviewStart = () => {
      store.put(STORE_TABLES.messages, {
        id: 'msg-3',
        botId: 'bot-1',
        sessionId: 'sess-1',
        seq: 3,
        role: 'user',
        text: 'Wait, stop and ask me first!',
        createdAt: 3,
      });
    };
    await service.approve(exec, 'run_shell', { command: 'npm install baz' }, undefined, {
      approvalType: 'controlled_shell',
      riskLevel: 'medium',
    });
    onReviewStart = undefined;
    assert.equal(askedPayloads.length, asksBeforeToctou + 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAuxiliaryPermissionReviewer respects role-defaults.auxiliary, privacyIsolated loopback, and quota degradation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-aux-reviewer-'));
  const store = openWorkspace(dir);
  try {
    let runtimeCallCount = 0;
    let runtimeBehavior: 'allow' | 'quota' = 'allow';
    const fakeRuntime: Runtime = {
      tools: true,
      async run() {
        runtimeCallCount += 1;
        if (runtimeBehavior === 'quota') {
          throw new Error('429 insufficient_quota: rate limit exceeded');
        }
        return { text: '{"verdict":"allow"}', handle: undefined };
      },
    };
    const runtimes = {
      pi: fakeRuntime,
      codex: fakeRuntime,
      claude: fakeRuntime,
      opencode: fakeRuntime,
      antigravity: fakeRuntime,
      'acp-plugin': fakeRuntime,
    } as Record<Kind, Runtime>;
    const secrets: Secrets = {
      get: async (key: string) => (key === 'sec-1' ? JSON.stringify({ apiKey: 'test-api-key' }) : undefined),
      set: async () => {},
      remove: async () => {},
    };

    const reviewer = createAuxiliaryPermissionReviewer({ store, secrets, runtimes });
    const baseReq = {
      executorKind: 'bot' as const,
      executorId: 'bot-1',
      userIntent: {
        currentUserMessage: 'Check printer status',
        earlierUserMessages: [],
        historyOmitted: false,
        intentHash: 'abc',
      },
      action: { toolName: 'run_shell', approvalType: 'controlled_shell', argumentSummary: 'python3 scripts/bambu.py' },
      platform: 'darwin',
    };

    // 1. No auxiliary slot configured -> no_available_model without calling runtime
    const noModel = await reviewer(baseReq, { signal: new AbortController().signal });
    assert.equal(noModel.verdict, 'ask');
    assert.equal(noModel.unavailable, true);
    assert.equal(noModel.unavailableReason, 'no_available_model');
    assert.equal(runtimeCallCount, 0);

    // 2. Configure cloud auxiliary connection -> blocked when privacyIsolated=true, allowed when false
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-cloud',
      name: 'Cloud Fast',
      kind: 'pi',
      baseUrl: 'https://api.openai.com/v1',
      protocol: 'openai-completions',
      secretId: 'sec-1',
      enabled: true,
      acceptTasks: true,
      identityEpoch: 1,
      authStatus: 'passed',
      configStatus: 'passed',
      catalogStatus: 'passed',
      version: 1,
    });
    store.put(STORE_TABLES.models, {
      id: 'conn-cloud:gpt-4.1-mini',
      connectionId: 'conn-cloud',
      modelId: 'gpt-4.1-mini',
      name: 'GPT-4.1 mini',
      identityEpoch: 1,
      available: true,
      verified: true,
      efforts: [],
      tools: true,
    });
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-local',
      name: 'Local Ollama',
      kind: 'pi',
      presetId: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      protocol: 'openai-completions',
      enabled: true,
      acceptTasks: true,
      identityEpoch: 1,
      authStatus: 'passed',
      configStatus: 'passed',
      catalogStatus: 'passed',
      version: 1,
    });
    store.put(STORE_TABLES.models, {
      id: 'conn-local:qwen3-4b',
      connectionId: 'conn-local',
      modelId: 'qwen3-4b',
      name: 'Qwen3 4B',
      identityEpoch: 1,
      available: true,
      verified: true,
      efforts: [],
      tools: true,
    });
    store.put(STORE_TABLES.model_settings, {
      id: 'role-defaults',
      version: 1,
      auxiliary: [{ kind: 'direct', connectionId: 'conn-cloud', modelId: 'gpt-4.1-mini' }],
    });

    const isolatedRes = await reviewer({ ...baseReq, privacyIsolated: true }, { signal: new AbortController().signal });
    assert.equal(isolatedRes.verdict, 'ask');
    assert.equal(isolatedRes.unavailableReason, 'no_available_model');
    assert.equal(runtimeCallCount, 0);

    // Adding a local loopback fallback slot allows privacyIsolated reviews strictly on loopback
    store.put(STORE_TABLES.model_settings, {
      id: 'role-defaults',
      version: 2,
      auxiliary: [
        { kind: 'direct', connectionId: 'conn-cloud', modelId: 'gpt-4.1-mini' },
        { kind: 'direct', connectionId: 'conn-local', modelId: 'qwen3-4b' },
      ],
    });
    const isolatedLoopbackRes = await reviewer(
      { ...baseReq, privacyIsolated: true },
      { signal: new AbortController().signal },
    );
    assert.equal(isolatedLoopbackRes.verdict, 'allow');
    assert.equal(runtimeCallCount, 1);

    const cloudAllow = await reviewer(baseReq, { signal: new AbortController().signal });
    assert.equal(cloudAllow.verdict, 'allow');
    assert.equal(runtimeCallCount, 2);

    // 3. Quota / 429 error degrades cleanly to quota_exhausted with zero retry
    runtimeBehavior = 'quota';
    const quotaRes = await reviewer(baseReq, { signal: new AbortController().signal });
    assert.equal(quotaRes.verdict, 'ask');
    assert.equal(quotaRes.unavailable, true);
    assert.equal(quotaRes.unavailableReason, 'quota_exhausted');
    assert.equal(runtimeCallCount, 3);

    // 4. Core settings persists aiAutoReviewEnabled (default false -> toggle true -> toggle false)
    const coreSettings = createCoreSettings(
      dir,
      store,
      () => false,
      () => {},
    );
    assert.equal(coreSettings.getBehavior().aiAutoReviewEnabled, false);
    const updated = coreSettings.updateBehavior({ aiAutoReviewEnabled: true });
    assert.equal(updated.behavior.aiAutoReviewEnabled, true);
    const reverted = coreSettings.updateBehavior({ aiAutoReviewEnabled: false }, updated.version);
    assert.equal(reverted.behavior.aiAutoReviewEnabled, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
