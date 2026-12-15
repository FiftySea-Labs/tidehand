import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAskUserQuestions } from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type Models, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  hasScopedPendingAskUser,
  resolveSessionDisplayActiveRun,
} from '../../renderer/features/bots/page/session-attention-state';
import type { AttentionItem } from '../../renderer/features/operations/live-types';
import { resolveMobileBotActiveStreamState } from '../../../apps/mobile/src/features/attention/lineageHelpers';
import { extractMcpContentItems, formatCodexToolContentItems } from '../models/mcp-result-format';
import { piProxy } from '../models/pi-proxy';
import {
  createAttention,
  findEligibleAskUserForMessage,
  type AttentionRecord,
  type NonBlockingInputAnsweredPayload,
} from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { ToolApprovalOptions } from '../tools/types';
import {
  ASK_USER_SPEC,
  executeAskUser,
  executeWithdrawAskUser,
  formatNonBlockingAskUserAnswer,
  REDACTED_SECRET_INPUT_PLACEHOLDER,
  WITHDRAW_ASK_USER_SPEC,
} from './ask-user-tool';
import { createDomains } from './index';
import {
  CAPTURE_SCREEN_SPEC,
  computeBoundedDimensions,
  executeCaptureScreen,
  isCaptureScreenEligibleRun,
  MAX_CAPTURE_PIXELS,
  resolveCaptureCropRect,
  type ScreenCaptureHost,
} from './screen-capture-tool';

const FAKE_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function makeRun(overrides?: Partial<Run> & { requestOverrides?: Partial<Run['request']> }): Run {
  const { requestOverrides, ...runOverrides } = overrides ?? {};
  return {
    id: 'run-1',
    status: 'running',
    createdAt: 1_000,
    lastSeq: 1,
    request: {
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      trigger: 'bot_message',
      origin: { principalId: 'owner' },
      ...requestOverrides,
    },
    ...runOverrides,
  } as Run;
}

function makeExecution(run: Run, askImpl?: (kind: 'approval' | 'input', details: Data) => Promise<Data>): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared: {
      system: '',
      messages: [],
      tools: [],
      metadata: {},
    },
    signal: controller.signal,
    ask:
      askImpl ??
      (async () => ({
        decision: 'allow',
      })),
    attempt: () => 'attempt-1',
    phase: () => {},
    callTool: async () => ({}),
    delta: () => {},
    recordStep: () => {},
    updateMetadata: () => {},
  } as unknown as Execution;
}

function makeMockCaptureHost(overrides?: Partial<ScreenCaptureHost>): ScreenCaptureHost {
  return {
    async listSources() {
      return {
        displays: [
          { id: '1', name: 'Built-in Retina Display', width: 2560, height: 1600, scaleFactor: 2, primary: true },
        ],
        windows: [{ id: 'window:42:0', name: 'Terminal', displayId: '1' }],
      };
    },
    async capture(params) {
      return {
        png: FAKE_PNG_BYTES,
        width: params.region ? Math.round(params.region.width) : 1280,
        height: params.region ? Math.round(params.region.height) : 800,
        sourceId: params.target === 'window' ? (params.windowId ?? 'window:42:0') : (params.displayId ?? 'screen:1:0'),
        sourceName: params.target === 'window' ? 'Terminal' : 'Built-in Retina Display',
      };
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Lightweight capture_screen (without CUA)
// ---------------------------------------------------------------------------

test('capture_screen spec contract and 4 MP dimension downscaling', () => {
  assert.equal(CAPTURE_SCREEN_SPEC.name, 'capture_screen');
  assert.equal(CAPTURE_SCREEN_SPEC.domain, 'workspace');
  assert.equal(CAPTURE_SCREEN_SPEC.approvalTier, 'L2_confirm');
  assert.equal(CAPTURE_SCREEN_SPEC.exposure, 'deferred');
  assert.equal(CAPTURE_SCREEN_SPEC.annotations.readOnlyHint, true);

  assert.deepEqual(computeBoundedDimensions(1280, 720), { width: 1280, height: 720 });
  const downscaled = computeBoundedDimensions(5120, 2880);
  assert.ok(downscaled.width * downscaled.height <= MAX_CAPTURE_PIXELS);
  assert.ok(downscaled.width > 2000 && downscaled.height > 1100);
});

test('capture_screen works without CUA: target="list" returns displays & windows with no screenshot or L2 prompt', async () => {
  let approveCalls = 0;
  let intentCalls = 0;
  const run = makeRun();
  const execution = makeExecution(run);

  const result = await executeCaptureScreen(
    {
      host: makeMockCaptureHost(),
      approve: async () => {
        approveCalls += 1;
      },
      intent: () => {
        intentCalls += 1;
      },
    },
    execution,
    { target: 'list' },
  );

  assert.equal(approveCalls, 0);
  assert.equal(intentCalls, 1);
  assert.equal(result.ok, true);
  assert.equal(Array.isArray(result.displays), true);
  assert.equal(Array.isArray(result.windows), true);
  assert.equal((result.displays as unknown[]).length, 1);
  assert.equal((result.windows as unknown[]).length, 1);
  assert.equal(extractMcpContentItems(result), undefined);
});

test('capture_screen returns bounded PNG MCP multimodal block compatible with extractMcpContentItems', async () => {
  const approvalCalls: Array<{ name: string; options?: ToolApprovalOptions }> = [];
  const run = makeRun();
  const execution = makeExecution(run);

  const result = await executeCaptureScreen(
    {
      host: makeMockCaptureHost(),
      getFrontmostApp: async () => ({ appName: 'Notes', bundleId: 'com.apple.Notes' }),
      approve: async (toolName, _payload, options) => {
        approvalCalls.push({ name: toolName, options });
      },
    },
    execution,
    { target: 'screen', displayId: '1', region: { x: 10, y: 20, width: 640, height: 480 } },
  );

  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0]?.name, 'capture_screen');
  assert.equal(approvalCalls[0]?.options?.riskLevel, 'medium');

  const mcpItems = extractMcpContentItems(result);
  assert.ok(mcpItems, 'Expected multimodal MCP content items');
  assert.equal(mcpItems.length, 2);
  assert.equal(mcpItems[0]?.type, 'text');
  const meta = JSON.parse((mcpItems[0] as { type: 'text'; text: string }).text) as Record<string, unknown>;
  assert.equal(meta.ok, true);
  assert.equal(meta.target, 'screen');
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
  assert.equal(meta.bytes, FAKE_PNG_BYTES.byteLength);
  assert.equal(meta.sourceName, 'Built-in Retina Display');

  assert.deepEqual(mcpItems[1], {
    type: 'image',
    data: FAKE_PNG_BYTES.toString('base64'),
    mimeType: 'image/png',
  });

  const codexItems = formatCodexToolContentItems(result);
  assert.equal(codexItems[1]?.type, 'inputImage');
  assert.equal(
    (codexItems[1] as { type: 'inputImage'; imageUrl: string }).imageUrl,
    `data:image/png;base64,${FAKE_PNG_BYTES.toString('base64')}`,
  );
});

test('capture_screen rejects oversized image exceeding 4 MP cap and rejects headless host', async () => {
  const run = makeRun();
  const execution = makeExecution(run);

  await assert.rejects(
    () =>
      executeCaptureScreen(
        {
          host: makeMockCaptureHost({
            async capture() {
              return {
                png: FAKE_PNG_BYTES,
                width: 4000,
                height: 2000,
                sourceId: 'screen:1:0',
                sourceName: '5K Display',
              };
            },
          }),
          trustedAutoApprove: true,
        },
        execution,
        { target: 'screen' },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_EXECUTION_FAILED',
  );

  await assert.rejects(
    () => executeCaptureScreen({ host: null, trustedAutoApprove: true }, execution, { target: 'screen' }),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
  );
});

test('capture_screen enforces owner-only interactive runs and rejects non-owner, group, and unattended runs', async () => {
  const host = makeMockCaptureHost();
  const blockedRuns: Array<{ label: string; run: Run; nonOwnerRun?: boolean }> = [
    { label: 'explicit nonOwnerRun flag', run: makeRun(), nonOwnerRun: true },
    {
      label: 'non-owner remote principal',
      run: makeRun({ requestOverrides: { origin: { principalId: 'member-1' } } }),
    },
    {
      label: 'non-owner channel DM',
      run: makeRun({
        requestOverrides: { origin: { kind: 'channel', chatType: 'dm', isOwner: false, senderId: 'guest-1' } },
      }),
    },
    {
      label: 'external group channel',
      run: makeRun({
        requestOverrides: { origin: { kind: 'channel', chatType: 'group', isOwner: true } },
      }),
    },
    {
      label: 'native group chat',
      run: makeRun({ requestOverrides: { trigger: 'group_message', origin: { isGroupChat: true } } }),
    },
    {
      label: 'scheduled run',
      run: makeRun({ requestOverrides: { trigger: 'schedule', origin: { scheduleId: 'sched-1' } } }),
    },
    {
      label: 'proactive run',
      run: makeRun({ requestOverrides: { trigger: 'proactive', origin: { unattended: true } } }),
    },
    {
      label: 'webhook run',
      run: makeRun({ requestOverrides: { trigger: 'bot_message', origin: { kind: 'webhook', webhookId: 'wh-1' } } }),
    },
    {
      label: 'webhookId origin without kind',
      run: makeRun({ requestOverrides: { trigger: 'bot_message', origin: { webhookId: 'wh-2' } } }),
    },
  ];

  for (const item of blockedRuns) {
    await assert.rejects(
      () =>
        executeCaptureScreen(
          { host, nonOwnerRun: item.nonOwnerRun, trustedAutoApprove: true },
          makeExecution(item.run),
          { target: 'screen' },
        ),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
      `Expected TOOL_NOT_AVAILABLE for ${item.label}`,
    );
  }
});

test('capture_screen auto-allows under owner Full access while elevating sensitive frontmost apps to high risk in non-trusted modes', async () => {
  const run = makeRun();
  const execution = makeExecution(run);

  // Trusted owner without sensitive app skips approval.
  let normalApprovals = 0;
  await executeCaptureScreen(
    {
      host: makeMockCaptureHost(),
      trustedAutoApprove: true,
      getFrontmostApp: async () => ({ appName: 'Visual Studio Code', bundleId: 'com.microsoft.VSCode' }),
      approve: async () => {
        normalApprovals += 1;
      },
    },
    execution,
    { target: 'screen' },
  );
  assert.equal(normalApprovals, 0);

  // Under owner Full access (`trustedAutoApprove: true`), sensitive frontmost apps proceed without popup
  // (aligned with Computer Use; macOS Screen Recording TCC remains enforced by the OS).
  let trustedSensitiveApprovals = 0;
  await executeCaptureScreen(
    {
      host: makeMockCaptureHost(),
      trustedAutoApprove: true,
      getFrontmostApp: async () => ({ appName: '1Password', bundleId: 'com.1password.1password' }),
      approve: async () => {
        trustedSensitiveApprovals += 1;
      },
    },
    execution,
    { target: 'screen' },
  );
  assert.equal(trustedSensitiveApprovals, 0, 'Expected owner Full access capture_screen to bypass sensitive-app popup');

  // Under non-trusted modes (`workspace_auto` / `ask`), sensitive frontmost apps still force high-risk confirmation.
  let recordedOptions: ToolApprovalOptions | undefined;
  await executeCaptureScreen(
    {
      host: makeMockCaptureHost(),
      trustedAutoApprove: false,
      getFrontmostApp: async () => ({ appName: '1Password', bundleId: 'com.1password.1password' }),
      approve: async (_name, _payload, options) => {
        recordedOptions = options;
      },
    },
    execution,
    { target: 'screen' },
  );
  assert.ok(recordedOptions, 'Expected forced approval when 1Password is frontmost in non-trusted mode');
  assert.equal(recordedOptions.riskLevel, 'high');
  assert.equal(recordedOptions.sensitiveReason, 'SENSITIVE_DESKTOP_APP');
  assert.equal(recordedOptions.destructive, true);
  assert.match(String(recordedOptions.destinationOverride ?? ''), /1Password/i);
  assert.match(String(recordedOptions.extraDetails?.warning ?? ''), /1Password/i);
});

test('capture_screen runs macOS Screen Recording TCC preflight gate and respects denial', async () => {
  const run = makeRun();
  const execution = makeExecution(run);
  let requestPromptCount = 0;

  const deniedTcc = {
    systemPermissions: {
      probeForPreflight: () => 'denied' as const,
      requestPermission: async () => {
        requestPromptCount += 1;
        return { id: 'screenRecording' as const, status: 'denied' as const };
      },
    },
  };

  await assert.rejects(
    () =>
      executeCaptureScreen({ host: makeMockCaptureHost(), trustedAutoApprove: true, tccGuard: deniedTcc }, execution, {
        target: 'screen',
      }),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'OS_PERMISSION_REQUIRED' &&
      (err.details?.osPermission as Data | undefined)?.permissionId === 'screenRecording',
  );
  assert.equal(requestPromptCount, 0);

  // target="list" when denied fails cleanly without prompting OS permission dialog.
  await assert.rejects(
    () =>
      executeCaptureScreen({ host: makeMockCaptureHost(), trustedAutoApprove: true, tccGuard: deniedTcc }, execution, {
        target: 'list',
      }),
    (err: unknown) => err instanceof HostError && err.code === 'OS_PERMISSION_REQUIRED',
  );
  assert.equal(requestPromptCount, 0);

  // target="list" when not-determined skips OS prompt cleanly.
  const notDeterminedTcc = {
    systemPermissions: {
      probeForPreflight: () => 'not-determined' as const,
      requestPermission: async () => {
        requestPromptCount += 1;
        return { id: 'screenRecording' as const, status: 'granted' as const };
      },
    },
  };
  const listed = await executeCaptureScreen({ host: makeMockCaptureHost(), tccGuard: notDeterminedTcc }, execution, {
    target: 'list',
  });
  assert.equal(listed.ok, true);
  assert.equal(requestPromptCount, 0);

  // When declined via fallback execution.ask, throws APPROVAL_DENIED.
  const declinedExec = makeExecution(run, async () => ({ decision: 'deny' }));
  await assert.rejects(
    () => executeCaptureScreen({ host: makeMockCaptureHost() }, declinedExec, { target: 'window' }),
    (err: unknown) => err instanceof HostError && err.code === 'APPROVAL_DENIED',
  );
});

// ---------------------------------------------------------------------------
// 2. ask_user isSecret (ephemeral masked input + redaction + direct-reply exclusion)
// ---------------------------------------------------------------------------

test('ask_user isSecret allows OTP/PIN, rejects durable credentials, rejects non-text & nonBlocking, and redacts persisted answer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ask-secret-'));
  const store = openWorkspace(root);
  const runsById = new Map<string, Run>();
  const attention = createAttention(store, (id) => runsById.get(id), Date.now);

  try {
    const run = makeRun({ id: 'run-secret-1', status: 'waiting_input' });
    runsById.set(run.id, run);
    store.put(STORE_TABLES.runs, run);

    // 1. isSecret on non-text type is rejected with INVALID_FIELD.
    await assert.rejects(
      () =>
        executeAskUser({
          execution: makeExecution(run),
          input: {
            questions: [
              {
                id: 'q1',
                question: 'Pick code source',
                type: 'single_select',
                options: [
                  { value: 'sms', label: 'SMS' },
                  { value: 'app', label: 'App' },
                ],
                isSecret: true,
              },
            ],
          },
          intent: () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 2. isSecret combined with nonBlocking is rejected with INVALID_FIELD.
    await assert.rejects(
      () =>
        executeAskUser({
          execution: makeExecution(run),
          input: {
            nonBlocking: true,
            questions: [{ id: 'otp', question: 'Enter your 6-digit OTP code', type: 'text', isSecret: true }],
          },
          intent: () => {},
          createNonBlockingAskUser: ({ run: r, summary, details }) =>
            attention.createNonBlockingInput(r, summary, details),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 3. Durable credential prompts remain forbidden even with isSecret: true.
    for (const forbiddenPrompt of [
      'Paste your OpenAI api_key',
      'Provide your OAuth access_token',
      'Enter your refresh_token',
      'Paste your private_key PEM',
      'Provide your ssh_key',
      'Enter your client_secret',
      'Provide your bearer_token',
    ]) {
      await assert.rejects(
        () =>
          executeAskUser({
            execution: makeExecution(run),
            input: {
              questions: [{ id: 'cred', question: forbiddenPrompt, type: 'text', isSecret: true }],
            },
            intent: () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
        `Expected SETTINGS_SECRET_FIELD_FORBIDDEN for "${forbiddenPrompt}"`,
      );
    }

    // 4. One-time OTP/PIN prompt with isSecret: true succeeds, sets hasSecretQuestion & ephemeralPrivacy,
    // excludes direct chat-box reply on both Host and Desktop, and redacts persisted attention_responses.
    const ac = new AbortController();
    const askExec = makeExecution(run, (kind, details) => attention.ask(run, kind, details, ac.signal));

    const askPromise = executeAskUser({
      execution: askExec,
      input: {
        title: 'Two-factor verification',
        questions: [
          {
            id: 'otp',
            header: '2FA',
            question: 'Enter your 6-digit OTP verification code',
            type: 'text',
            isSecret: true,
          },
        ],
      },
      intent: () => {},
    });

    const pending = (attention.handlers['attention.list']!({}) as AttentionRecord[]).find(
      (item) => item.status === 'pending' && item.runId === run.id,
    );
    assert.ok(pending, 'Expected pending ask_user attention record');
    assert.equal(pending.details.hasSecretQuestion, true);
    assert.equal(pending.details.ephemeralPrivacy, true);

    // parseAskUserQuestions preserves isSecret: true.
    const parsedQuestions = parseAskUserQuestions(pending.details.questions);
    assert.equal(parsedQuestions.length, 1);
    assert.equal(parsedQuestions[0]?.isSecret, true);

    // Normal question has isSecret: false.
    const normalParsed = parseAskUserQuestions([{ id: 'q1', question: 'Favorite color?', type: 'text' }]);
    assert.equal(normalParsed[0]?.isSecret, false);

    // Host direct-reply lookup excludes secret ask_user card.
    const directReplyCandidate = findEligibleAskUserForMessage(store, {
      botId: 'bot-1',
      sessionId: 'sess-1',
      callerPrincipalId: 'owner',
    });
    assert.equal(directReplyCandidate, undefined);

    // Desktop hasScopedPendingAskUser excludes secret ask_user card.
    assert.equal(
      hasScopedPendingAskUser([pending as unknown as AttentionItem], [run], {
        botId: 'bot-1',
        sessionId: 'sess-1',
      }),
      false,
    );

    // Respond via card with a one-time secret code.
    const secretCode = '847291-SUPER-EPHEMERAL-OTP';
    attention.handlers['attention.respond']!({
      attentionId: pending.id,
      requestId: 'req-secret-answer-1',
      expectedVersion: pending.version,
      decision: 'allow',
      answer: JSON.stringify({ answers: { otp: secretCode } }),
    });

    const toolResult = await askPromise;
    assert.equal(toolResult.status, 'answered');
    assert.deepEqual(toolResult.answers, { otp: secretCode });

    // Verify attention_responses persisted { redacted: true } and ZERO plaintext secret in SQLite.
    const persistedResponse = store.get(STORE_TABLES.attention_responses, 'req-secret-answer-1');
    assert.ok(persistedResponse);
    assert.equal(persistedResponse.redacted, true);
    assert.equal('answer' in persistedResponse, false);
    assert.equal(JSON.stringify(persistedResponse).includes(secretCode), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. ask_user nonBlocking + withdraw_ask_user
// ---------------------------------------------------------------------------

test('ask_user nonBlocking returns immediately without blocking run, resolves after run settles, and triggers onNonBlockingInputAnswered', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ask-nonblocking-'));
  const store = openWorkspace(root);
  const runsById = new Map<string, Run>();
  const answeredCallbacks: NonBlockingInputAnsweredPayload[] = [];
  const attention = createAttention(store, (id) => runsById.get(id), Date.now, {
    onNonBlockingInputAnswered: (payload) => {
      answeredCallbacks.push(payload);
    },
  });

  try {
    // Reject nonBlocking on non-BOT / non-interactive runs.
    const flowRun = makeRun({
      id: 'run-flow-1',
      requestOverrides: { executor: { kind: 'flow', id: 'flow-1' }, trigger: 'flow_manual' },
    });
    await assert.rejects(
      () =>
        executeAskUser({
          execution: makeExecution(flowRun),
          input: {
            nonBlocking: true,
            questions: [{ id: 'q1', question: 'Continue?', type: 'text' }],
          },
          intent: () => {},
          createNonBlockingAskUser: ({ run: r, summary, details }) =>
            attention.createNonBlockingInput(r, summary, details),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    const run = makeRun({ id: 'run-nb-1', status: 'running' });
    runsById.set(run.id, run);
    store.put(STORE_TABLES.runs, run);

    let askCalled = false;
    const exec = makeExecution(run, async () => {
      askCalled = true;
      return { decision: 'allow' };
    });

    const result = await executeAskUser({
      execution: exec,
      input: {
        title: 'Deployment preference',
        nonBlocking: true,
        questions: [
          {
            id: 'env',
            question: 'Which environment should I target next?',
            type: 'single_select',
            options: [
              { value: 'staging', label: 'Staging' },
              { value: 'prod', label: 'Production' },
            ],
          },
        ],
      },
      intent: () => {},
      createNonBlockingAskUser: ({ run: r, summary, details }) => attention.createNonBlockingInput(r, summary, details),
    });

    assert.equal(askCalled, false, 'nonBlocking ask_user must not park run via execution.ask');
    assert.equal(result.status, 'pending');
    assert.equal(result.nonBlocking, true);
    assert.equal(typeof result.attentionId, 'string');
    assert.deepEqual(result.questionIds, ['env']);

    const attentionId = String(result.attentionId);
    const created = attention.get(attentionId);
    assert.ok(created);
    assert.equal(created.status, 'pending');
    assert.equal(created.kind, 'input');
    assert.equal(created.details.nonBlocking, true);

    // Simulate originating run finishing (terminal status + invalidateRun).
    const settledRun: Run = { ...run, status: 'succeeded', endedAt: Date.now() };
    runsById.set(run.id, settledRun);
    store.put(STORE_TABLES.runs, settledRun);
    attention.invalidateRun(run.id);

    // Pending non-blocking attention must survive run settlement!
    const stillPending = attention.get(attentionId);
    assert.equal(stillPending?.status, 'pending');

    // Non-blocking cards must not hijack direct chat-box reply.
    assert.equal(
      findEligibleAskUserForMessage(store, {
        botId: 'bot-1',
        sessionId: 'sess-1',
        callerPrincipalId: 'owner',
      }),
      undefined,
    );
    assert.equal(
      hasScopedPendingAskUser([stillPending as unknown as AttentionItem], [settledRun], {
        botId: 'bot-1',
        sessionId: 'sess-1',
      }),
      false,
    );

    // User answers AFTER the originating run has already settled.
    const serializedAnswer = JSON.stringify({ answers: { env: 'staging' } });
    const respondResult = attention.handlers['attention.respond']!({
      attentionId,
      requestId: 'req-nb-answer-1',
      expectedVersion: stillPending!.version,
      decision: 'allow',
      answer: serializedAnswer,
    }) as { id: string; version: number };

    assert.equal(respondResult.id, attentionId);
    assert.equal(attention.get(attentionId)?.status, 'resolved');

    const storedResp = store.get(STORE_TABLES.attention_responses, 'req-nb-answer-1');
    assert.equal(storedResp?.answer, serializedAnswer);

    assert.equal(answeredCallbacks.length, 1);
    assert.equal(answeredCallbacks[0]?.record.id, attentionId);
    assert.equal(answeredCallbacks[0]?.record.status, 'resolved');
    assert.equal(answeredCallbacks[0]?.run.id, run.id);
    assert.equal(answeredCallbacks[0]?.answer, serializedAnswer);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('withdraw_ask_user cancels unanswered non-blocking attention and enforces BOT/session ownership', async () => {
  assert.equal(WITHDRAW_ASK_USER_SPEC.name, 'withdraw_ask_user');
  assert.equal(WITHDRAW_ASK_USER_SPEC.approvalTier, 'L0_auto');
  assert.equal(WITHDRAW_ASK_USER_SPEC.exposure, 'deferred');
  assert.equal(ASK_USER_SPEC.exposure, 'direct');

  const root = mkdtempSync(join(tmpdir(), 'tidehand-ask-withdraw-'));
  const store = openWorkspace(root);
  const runsById = new Map<string, Run>();
  const attention = createAttention(store, (id) => runsById.get(id), Date.now);

  try {
    const run = makeRun({ id: 'run-wd-1', status: 'running' });
    runsById.set(run.id, run);
    store.put(STORE_TABLES.runs, run);

    const posted = await executeAskUser({
      execution: makeExecution(run),
      input: {
        nonBlocking: true,
        questions: [{ id: 'q1', question: 'Should I keep digging?', type: 'text' }],
      },
      intent: () => {},
      createNonBlockingAskUser: ({ run: r, summary, details }) => attention.createNonBlockingInput(r, summary, details),
    });
    const attentionId = String(posted.attentionId);

    // Different BOT cannot withdraw.
    const otherBotRun = makeRun({
      id: 'run-other-bot',
      requestOverrides: { executor: { kind: 'bot', id: 'bot-2' }, target: { sessionId: 'sess-1' } },
    });
    await assert.rejects(
      () =>
        executeWithdrawAskUser({
          execution: makeExecution(otherBotRun),
          input: { attentionId },
          intent: () => {},
          withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
    );

    // Different session on same BOT cannot withdraw.
    const otherSessionRun = makeRun({
      id: 'run-other-sess',
      requestOverrides: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 'sess-2' } },
    });
    await assert.rejects(
      () =>
        executeWithdrawAskUser({
          execution: makeExecution(otherSessionRun),
          input: { attentionId },
          intent: () => {},
          withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
    );

    // Same BOT & session cleanly withdraws the unanswered card.
    const withdrawResult = await executeWithdrawAskUser({
      execution: makeExecution(run),
      input: { attentionId, reason: 'Found the answer in workspace docs.' },
      intent: () => {},
      withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
    });

    assert.equal(withdrawResult.ok, true);
    assert.equal(withdrawResult.withdrawn, true);
    assert.equal(withdrawResult.status, 'cancelled');

    const updated = attention.get(attentionId);
    assert.equal(updated?.status, 'cancelled');
    assert.equal(updated?.details.withdrawn, true);
    assert.equal(updated?.details.withdrawReason, 'Found the answer in workspace docs.');

    // Subsequent attention.respond fails with ATTENTION_INACTIVE.
    assert.throws(
      () =>
        attention.handlers['attention.respond']!({
          attentionId,
          requestId: 'req-late-answer',
          expectedVersion: updated!.version,
          decision: 'allow',
          answer: 'Late answer',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ATTENTION_INACTIVE',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. CR regression coverage (P0/P1/P2 fixes)
// ---------------------------------------------------------------------------

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('3B-P0-2: ask_user({ isSecret: true }) never leaks plaintext into SQLite runs/events, spill cache, or pi-proxy relay summary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-secret-e2e-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  const secretPin = '948271-SECRET-PIN';
  let inMemoryToolResult: Data | undefined;

  const mockModels: Models = {
    handlers: {},
    execute: async (execution) => {
      const attemptId = execution.attempt({ kind: 'test' });
      const res = (await execution.callTool(attemptId, 'call-otp-1', 'ask_user', {
        title: '2FA Check',
        questions: [{ id: 'otp', question: 'Enter 2FA code', type: 'text', isSecret: true }],
      })) as Data;
      inMemoryToolResult = res;
      return { text: 'Verified.' };
    },
  };
  runtime.configure(domains, mockModels);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Auth Helper', role: 'Assistant' }) as { id: string };
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-secret-e2e-1',
      text: 'Verify my login',
    }) as { runId: string; sessionId: string };

    let pending: AttentionRecord | undefined;
    await waitForCondition(() => {
      pending = (runtime.handlers['attention.list']!({}) as AttentionRecord[]).find(
        (item) => item.runId === sent.runId && item.status === 'pending',
      );
      return Boolean(pending);
    });

    runtime.handlers['attention.respond']!({
      attentionId: pending!.id,
      requestId: 'resp-secret-e2e-1',
      expectedVersion: pending!.version,
      decision: 'allow',
      answer: JSON.stringify({ answers: { otp: secretPin } }),
    });

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded');

    // Model receives the real OTP in-memory for the current turn.
    assert.equal(inMemoryToolResult?.status, 'answered');
    assert.deepEqual(inMemoryToolResult?.answers, { otp: secretPin });

    // ZERO plaintext secret in SQLite attention_responses, runs table, or run_events.
    const storedResp = store.get(STORE_TABLES.attention_responses, 'resp-secret-e2e-1');
    assert.equal(storedResp?.redacted, true);
    assert.equal(JSON.stringify(storedResp).includes(secretPin), false);

    const storedRun = store.get<Run>(STORE_TABLES.runs, sent.runId);
    assert.ok(storedRun);
    assert.equal(JSON.stringify(storedRun).includes(secretPin), false);
    const askStep = (storedRun.steps ?? []).find((step) => step.name === 'ask_user');
    assert.ok(askStep, 'Expected recorded ask_user step on persisted run');
    assert.equal(askStep.outputPreview, REDACTED_SECRET_INPUT_PLACEHOLDER);

    const events = runtime.runs.events(sent.runId, 0, 500);
    assert.equal(JSON.stringify(events).includes(secretPin), false);

    // pi-proxy cross-provider step relay summary must also redact secret ask_user answers.
    const proxyAc = new AbortController();
    const proxy = await piProxy({
      connection: {
        id: 'conn-1',
        version: 1,
        name: 'Test',
        kind: 'pi',
        provider: 'openai',
        protocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:1',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        authKind: 'api_key',
        models: [],
      },
      modelId: 'gpt-4o-mini',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'Verify login' }],
      tools: [
        {
          name: 'ask_user',
          description: 'Ask user',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      sessionMode: 'new_ephemeral',
      signal: proxyAc.signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      ask: async () => ({ decision: 'allow' }),
      callTool: async () => ({ status: 'answered', answers: { otp: secretPin } }),
    });
    try {
      proxy.markStarted();
      const resp = await fetch(`${proxy.baseUrl}/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'tc-secret-1',
          name: 'ask_user',
          input: { questions: [{ id: 'otp', question: 'Enter 2FA code', isSecret: true }] },
        }),
      });
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { result: Data };
      assert.deepEqual(body.result.answers, { otp: secretPin });

      const snapshot = proxy.stepRelaySnapshot();
      assert.ok(snapshot && snapshot.records.length === 1);
      assert.equal(snapshot.records[0]?.resultSummary, REDACTED_SECRET_INPUT_PLACEHOLDER);
      assert.equal(JSON.stringify(snapshot).includes(secretPin), false);
    } finally {
      await proxy.close();
    }
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('3B-P0-3 & 3B-P2: real createRuntime + createDomains wires attentionControls for nonBlocking ask_user/withdraw and isolates flow_builder targetKey', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-real-assembly-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  assert.ok(runtime.runs.attentionControls, 'createRuntime(...).runs.attentionControls must be defined');
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);

  let postedAttentionId: string | undefined;
  let withdrawResult: Data | undefined;
  let releaseFlowRun: (() => void) | undefined;
  const flowStarted = new Promise<void>((resolve) => {
    const orig = resolve;
    void orig;
  });
  let markFlowStarted!: () => void;
  const flowStartedBarrier = new Promise<void>((resolve) => {
    markFlowStarted = resolve;
  });
  void flowStarted;

  const mockModels: Models = {
    handlers: {},
    execute: async (execution) => {
      if (execution.run.request.trigger === 'flow_manual') {
        const attemptId = execution.attempt({ kind: 'test' });
        execution.phase(attemptId, 'accepted');
        markFlowStarted();
        await new Promise<void>((resolve) => {
          releaseFlowRun = resolve;
        });
        return { text: 'Flow run done.' };
      }
      if (execution.run.request.trigger === 'flow_builder') {
        return { text: JSON.stringify({ summary: 'Builder update', operations: [] }) };
      }
      const text = String(execution.run.request.input?.text ?? '');
      if (text.includes('post-and-withdraw')) {
        const attemptId = execution.attempt({ kind: 'test' });
        const posted = (await execution.callTool(attemptId, 'nb-post-1', 'ask_user', {
          nonBlocking: true,
          questions: [{ id: 'q1', question: 'Keep waiting?', type: 'text' }],
        })) as Data;
        postedAttentionId = String(posted.attentionId);
        withdrawResult = (await execution.callTool(attemptId, 'nb-wd-1', 'tool_call', {
          name: 'withdraw_ask_user',
          arguments: { attentionId: postedAttentionId, reason: 'No longer needed' },
        })) as Data;
        return { text: 'Posted and withdrawn.' };
      }
      return { text: 'Follow-up handled.' };
    },
  };
  runtime.configure(domains, mockModels);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Assembly Bot', role: 'Helper' }) as { id: string };
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-assembly-1',
      text: 'post-and-withdraw',
    }) as { runId: string; sessionId: string };

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded', `Run failed: ${settled.error}`);
    assert.ok(postedAttentionId);
    assert.equal(withdrawResult?.ok, true);
    assert.equal(withdrawResult?.withdrawn, true);
    assert.equal(runtime.getAttention(postedAttentionId)?.status, 'cancelled');

    // Verify flow_builder uses an isolated targetKey and does not block behind an active Flow run.
    const flow = domains.handlers['flows.save']!({
      name: 'Concurrent Flow',
      goal: 'Test concurrency',
      steps: [{ id: 's1', instruction: 'Run step' }],
      output: 'Summary',
    }) as { id: string };
    const flowRun = runtime.runs.start({
      requestId: 'flow-run-concurrent-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
    });
    await flowStartedBarrier;

    const builderRun = runtime.runs.start({
      requestId: 'flow-builder-concurrent-1',
      trigger: 'flow_builder',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      origin: { kind: 'flow_builder' },
      input: { text: 'Add a step' },
    });
    const builderSettled = await runtime.runs.wait(builderRun.id);
    assert.equal(builderSettled.status, 'succeeded', 'flow_builder must finish without blocking on active flow run');
    assert.equal(runtime.runs.get(flowRun.id)?.status, 'running');

    releaseFlowRun?.();
    const flowSettled = await runtime.runs.wait(flowRun.id);
    assert.equal(flowSettled.status, 'succeeded');
  } finally {
    releaseFlowRun?.();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('3B-P0-4 & 3B-P1-4: non-owner nonBlocking ask_user enforces requesterOnly, preserves non-owner origin, formats answer text, steers active run, and avoids waiting_input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-nb-nonowner-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);

  const steeredCalls: Array<{ runId: string; text: string }> = [];
  let releaseSteerableRun: (() => void) | undefined;
  let markSteerableActive!: () => void;
  const steerableActive = new Promise<void>((resolve) => {
    markSteerableActive = resolve;
  });

  const mockModels: Models = {
    handlers: {},
    steer: async (runId, msg) => {
      steeredCalls.push({ runId, text: msg.content });
      return 'steered';
    },
    execute: async (execution) => {
      const text = String(execution.run.request.input?.text ?? '');
      if (text.includes('ask-nonblocking')) {
        const attemptId = execution.attempt({ kind: 'test' });
        await execution.callTool(attemptId, 'nb-1', 'ask_user', {
          nonBlocking: true,
          questions: [
            {
              id: 'env',
              question: 'Which environment should I target next?',
              type: 'single_select',
              options: [
                { value: 'staging', label: 'Staging' },
                { value: 'prod', label: 'Production' },
              ],
            },
          ],
        });
        return { text: 'Continuing while you decide.' };
      }
      if (text.includes('stay-running-and-ask')) {
        const attemptId = execution.attempt({ kind: 'test' });
        execution.phase(attemptId, 'accepted');
        await execution.callTool(attemptId, 'nb-steer-1', 'ask_user', {
          nonBlocking: true,
          questions: [{ id: 'color', question: 'Preferred theme?', type: 'text' }],
        });
        markSteerableActive();
        await new Promise<void>((resolve) => {
          releaseSteerableRun = resolve;
        });
        return { text: 'Done with steer.' };
      }
      return { text: 'Received follow-up.' };
    },
  };
  runtime.configure(domains, mockModels);
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Shared Bot', role: 'Helper' }) as { id: string };
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-nb-member1',
      text: 'ask-nonblocking',
      origin: { principalId: 'member-1' },
    }) as { runId: string; sessionId: string };

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded');

    const card = (runtime.handlers['attention.list']!({}) as AttentionRecord[]).find(
      (item) => item.runId === sent.runId && item.status === 'pending',
    );
    assert.ok(card, 'Expected pending non-blocking ask_user card');
    assert.equal(card.details.nonBlocking, true);
    assert.equal(card.details.requesterOnly, true, 'Non-owner nonBlocking card must force requesterOnly: true');

    // Desktop & Mobile status projections must NOT mark nonBlocking cards as waiting_input.
    const activeRunSample = makeRun({ id: sent.runId, status: 'running' });
    const desktopProjected = resolveSessionDisplayActiveRun(
      activeRunSample,
      [activeRunSample],
      [card as unknown as AttentionItem],
      { botId: bot.id, sessionId: sent.sessionId },
    );
    assert.equal(desktopProjected?.status, 'running');

    const mobileProjected = resolveMobileBotActiveStreamState({
      streamStatus: 'running',
      inlineAttentions: [
        {
          id: card.id,
          version: card.version,
          runId: card.runId,
          kind: 'input',
          status: 'pending',
          details: card.details,
          createdAt: card.createdAt,
        },
      ],
    });
    assert.equal(mobileProjected.effectiveStatus, 'running');
    assert.equal(mobileProjected.isWaiting, false);

    // Another non-owner CANNOT answer member-1's requesterOnly nonBlocking card.
    assert.throws(
      () =>
        runtime.handlers['attention.respond']!({
          attentionId: card.id,
          requestId: 'resp-wrong-member',
          expectedVersion: card.version,
          decision: 'allow',
          answer: JSON.stringify({ answers: { env: 'prod' } }),
          origin: { principalId: 'member-2' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
    );

    // Original requester (member-1) answers -> follow-up run preserves member-1 origin and formatted text (not raw JSON).
    runtime.handlers['attention.respond']!({
      attentionId: card.id,
      requestId: 'resp-member1-ok',
      expectedVersion: card.version,
      decision: 'allow',
      answer: JSON.stringify({ answers: { env: 'staging' } }),
      origin: { principalId: 'member-1' },
    });

    let followUpRun: Run | undefined;
    await waitForCondition(() => {
      const runs = store.list<Run>(STORE_TABLES.runs);
      followUpRun = runs.find(
        (r) =>
          r.id !== sent.runId && r.request.target.sessionId === sent.sessionId && r.request.trigger === 'bot_message',
      );
      return Boolean(followUpRun);
    });
    assert.ok(followUpRun, 'Expected follow-up run submitted after nonBlocking answer');
    assert.equal(followUpRun.request.origin?.principalId, 'member-1', 'Must never escalate non-owner to owner');
    const submittedText = String(followUpRun.request.input?.text ?? '');
    assert.equal(submittedText, 'Answer to "Which environment should I target next?": Staging');
    assert.equal(submittedText.startsWith('{'), false);
    await runtime.runs.wait(followUpRun.id);

    // Verify helper directly for multi-question formatting too.
    assert.equal(
      formatNonBlockingAskUserAnswer(
        {
          questions: [
            { id: 'q1', question: 'Region?' },
            { id: 'q2', question: 'Tier?' },
          ],
        },
        JSON.stringify({ answers: { q1: 'us-east', q2: 'pro' } }),
      ),
      'Answer to "Region?": us-east\nAnswer to "Tier?": pro',
    );

    // Steer-first when the session currently has an active running turn.
    const activeSent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-nb-steer-1',
      text: 'stay-running-and-ask',
    }) as { runId: string; sessionId: string };
    await steerableActive;

    const steerCard = (runtime.handlers['attention.list']!({}) as AttentionRecord[]).find(
      (item) => item.runId === activeSent.runId && item.status === 'pending',
    );
    assert.ok(steerCard);
    runtime.handlers['attention.respond']!({
      attentionId: steerCard.id,
      requestId: 'resp-steer-ok',
      expectedVersion: steerCard.version,
      decision: 'allow',
      answer: JSON.stringify({ answers: { color: 'Sage' } }),
    });
    await waitForCondition(() => steeredCalls.length === 1);
    assert.equal(steeredCalls[0]?.runId, activeSent.runId);
    assert.equal(steeredCalls[0]?.text, 'Answer to "Preferred theme?": Sage');

    releaseSteerableRun?.();
    await runtime.runs.wait(activeSent.runId);
  } finally {
    releaseSteerableRun?.();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('3B-P1-1: withdraw_ask_user blocks non-owner withdrawing owner card in shared chat, rejects empty sessionId, and enforces interactive trigger', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-wd-hardening-'));
  const store = openWorkspace(root);
  const runsById = new Map<string, Run>();
  const attention = createAttention(store, (id) => runsById.get(id), Date.now);

  try {
    const ownerRun = makeRun({
      id: 'run-owner-shared',
      requestOverrides: {
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'shared-sess-1' },
        origin: { principalId: 'owner' },
      },
    });
    runsById.set(ownerRun.id, ownerRun);
    store.put(STORE_TABLES.runs, ownerRun);

    const posted = await executeAskUser({
      execution: makeExecution(ownerRun),
      input: {
        nonBlocking: true,
        questions: [{ id: 'q1', question: 'Approve release window?', type: 'text' }],
      },
      intent: () => {},
      createNonBlockingAskUser: ({ run, summary, details }) => attention.createNonBlockingInput(run, summary, details),
    });
    const attentionId = String(posted.attentionId);

    // Non-owner in the SAME shared session cannot withdraw the owner's card.
    const nonOwnerSameSessionRun = makeRun({
      id: 'run-member-shared',
      requestOverrides: {
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'shared-sess-1' },
        origin: { principalId: 'member-1' },
      },
    });
    await assert.rejects(
      () =>
        executeWithdrawAskUser({
          execution: makeExecution(nonOwnerSameSessionRun),
          input: { attentionId },
          intent: () => {},
          withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
    );

    // Missing/empty sessionId is rejected in both executeWithdrawAskUser and withdrawNonBlockingInput.
    const noSessionRun = makeRun({
      id: 'run-no-sess',
      requestOverrides: { executor: { kind: 'bot', id: 'bot-1' }, target: {} },
    });
    await assert.rejects(
      () =>
        executeWithdrawAskUser({
          execution: makeExecution(noSessionRun),
          input: { attentionId },
          intent: () => {},
          withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
    assert.throws(
      () => attention.withdrawNonBlockingInput(attentionId, { botId: 'bot-1', sessionId: '' }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // Unattended/scheduled runs cannot invoke withdraw_ask_user.
    const scheduledRun = makeRun({
      id: 'run-sched-wd',
      requestOverrides: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'shared-sess-1' },
        origin: { scheduleId: 'sched-1' },
      },
    });
    await assert.rejects(
      () =>
        executeWithdrawAskUser({
          execution: makeExecution(scheduledRun),
          input: { attentionId },
          intent: () => {},
          withdrawNonBlockingAskUser: (id, scope, reason) => attention.withdrawNonBlockingInput(id, scope, reason),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('3B-P1-2: capture_screen rejects out-of-bounds regions, scales DIP crop coordinates, flags sensitive target windows even when TideHand is frontmost, and rejects flow_manual & external IM', async () => {
  // 1. resolveCaptureCropRect rejects out-of-bounds and non-positive regions instead of clamping to 1px.
  for (const badRegion of [
    { x: 1440, y: 0, width: 100, height: 100 },
    { x: 0, y: 900, width: 100, height: 100 },
    { x: -10, y: 0, width: 100, height: 100 },
    { x: 0, y: -5, width: 100, height: 100 },
    { x: 10, y: 10, width: 0, height: 100 },
    { x: 10, y: 10, width: 100, height: -20 },
  ]) {
    assert.throws(
      () => resolveCaptureCropRect(badRegion, { width: 2880, height: 1800 }, { width: 1440, height: 900 }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      `Expected INVALID_FIELD for ${JSON.stringify(badRegion)}`,
    );
  }

  // Scales Retina logical DIP coordinates accurately into thumbnail pixel space.
  assert.deepEqual(
    resolveCaptureCropRect(
      { x: 720, y: 450, width: 720, height: 450 },
      { width: 2560, height: 1600 },
      { width: 1440, height: 900 },
    ),
    { x: 1280, y: 800, width: 1280, height: 800 },
  );

  // executeCaptureScreen throws INVALID_FIELD for out-of-bounds display region.
  const ownerRun = makeRun();
  await assert.rejects(
    () =>
      executeCaptureScreen(
        {
          host: makeMockCaptureHost(),
          trustedAutoApprove: true,
        },
        makeExecution(ownerRun),
        { target: 'screen', displayId: '1', region: { x: 3000, y: 10, width: 200, height: 200 } },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );

  // 2. Sensitive target window escalates approval even when frontmost app is TideHand and trustedAutoApprove is true.
  let recordedOptions: ToolApprovalOptions | undefined;
  const sensitiveWindowHost = makeMockCaptureHost({
    async listSources() {
      return {
        displays: [
          { id: '1', name: 'Built-in Retina Display', width: 1440, height: 900, scaleFactor: 2, primary: true },
        ],
        windows: [
          { id: 'window:10:0', name: 'Terminal', displayId: '1' },
          { id: 'window:99:0', name: '1Password — Personal Vault', displayId: '1' },
        ],
      };
    },
    async capture(params) {
      return {
        png: FAKE_PNG_BYTES,
        width: 800,
        height: 600,
        sourceId: params.windowId ?? 'window:99:0',
        sourceName: '1Password — Personal Vault',
      };
    },
  });
  // Under non-trusted modes, targeting a sensitive window still forces high-risk approval even when TideHand is frontmost.
  await executeCaptureScreen(
    {
      host: sensitiveWindowHost,
      trustedAutoApprove: false,
      getFrontmostApp: async () => ({ appName: 'TideHand', bundleId: 'com.tidehand.desktop' }),
      approve: async (_name, _payload, options) => {
        recordedOptions = options;
      },
    },
    makeExecution(ownerRun),
    { target: 'window', windowId: 'window:99:0' },
  );
  assert.ok(recordedOptions, 'Expected forced high-risk approval when targeting 1Password window in non-trusted mode');
  assert.equal(recordedOptions.riskLevel, 'high');
  assert.equal(recordedOptions.sensitiveReason, 'SENSITIVE_DESKTOP_APP');
  assert.equal(recordedOptions.destructive, true);
  assert.match(String(recordedOptions.destinationOverride ?? ''), /1Password/i);

  // 3. Rejects flow_manual and external IM channel owner DMs (matching register-tools.ts).
  const flowManualRun = makeRun({
    requestOverrides: {
      executor: { kind: 'flow', id: 'flow-1' },
      trigger: 'flow_manual',
      origin: { principalId: 'owner' },
    },
  });
  const externalImOwnerDmRun = makeRun({
    requestOverrides: {
      executor: { kind: 'bot', id: 'bot-1' },
      trigger: 'bot_message',
      origin: { kind: 'channel', chatType: 'dm', isOwner: true, principalId: 'owner' },
    },
  });
  assert.equal(isCaptureScreenEligibleRun(flowManualRun), false);
  assert.equal(isCaptureScreenEligibleRun(externalImOwnerDmRun), false);
  assert.equal(isCaptureScreenEligibleRun(ownerRun), true);

  for (const blocked of [flowManualRun, externalImOwnerDmRun]) {
    await assert.rejects(
      () =>
        executeCaptureScreen({ host: makeMockCaptureHost(), trustedAutoApprove: true }, makeExecution(blocked), {
          target: 'screen',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
  }
});

test('3B-P2: DURABLE_CREDENTIAL_PROMPT_RE rejects durable integration passwords even with isSecret: true', async () => {
  const run = makeRun();
  for (const prompt of [
    'Enter your database password',
    'Provide the db password',
    'Paste db_password for staging',
    'Enter smtp password',
    'Provide redis password',
    'Enter postgres password',
    'Enter mysql password',
    'Enter ssh password',
  ]) {
    await assert.rejects(
      () =>
        executeAskUser({
          execution: makeExecution(run),
          input: { questions: [{ id: 'p1', question: prompt, type: 'text', isSecret: true }] },
          intent: () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
      `Expected SETTINGS_SECRET_FIELD_FORBIDDEN for "${prompt}"`,
    );
  }
});
