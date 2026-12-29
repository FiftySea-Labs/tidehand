import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { evaluateScheduleReadiness, hasEnabledScheduleForExecutor } from '../policy/schedule-readiness';
import { canResolveUnattendedBlockViaTrustedUpgrade } from '../policy/trusted-policy';
import { projectRunSummary } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { createDomains } from './index';

function makeExecution(
  run: Run,
  prepared: PreparedRun,
  askFn: (kind: 'approval' | 'input', details: Data) => Promise<{ decision: 'allow' | 'deny'; answer?: string }>,
): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared,
    signal: controller.signal,
    delta: () => {},
    attempt: () => 'att-0',
    phase: () => {},
    ask: async (kind, details) => askFn(kind, details),
    callTool: async () => ({}),
  };
}

test('AC-1/AC-2/AC-3/AC-4: pinned Flow steps auto-allow under workspace_auto, readiness preflight detects blockers, and unattended provenance bubbles cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-perm-align-'));
  try {
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const scheduler = createScheduler(store, runtime, domains);

    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted Reader Bot',
      role: 'Sync reading stats.',
      permissionPolicy: 'trusted',
    }) as { id: string; version: number };

    const autoBot = domains.handlers['bots.save']!({
      name: 'Auto Helper Bot',
      role: 'Helper bot under workspace_auto.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    const askBot = domains.handlers['bots.save']!({
      name: 'Ask Guarded Bot',
      role: 'Bot under ask.',
      permissionPolicy: 'ask',
    }) as { id: string; version: number };

    // 1. workspace_auto Flow with statically pinned object_call targeting a trusted BOT
    const pinnedAutoFlow = domains.handlers['flows.save']!({
      name: 'Daily Reading Sync Flow',
      goal: 'Sync stats via pinned trusted BOT',
      steps: [
        {
          id: 's1',
          title: 'Precheck',
          kind: 'object_call',
          targetBotId: trustedBot.id,
          instruction: 'Check rules',
        },
        {
          id: 's2',
          title: 'Summarize',
          kind: 'instruction',
          instruction: 'Summarize result',
        },
      ],
      output: 'Summary',
      completion: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    // 1a. Readiness report MUST be ready=true (no false alarm on Flow or trusted child BOT)
    const pinnedReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: pinnedAutoFlow.id });
    assert.equal(pinnedReadiness.ready, true);
    assert.equal(pinnedReadiness.blockers.length, 0);

    // 1b. Scheduled run invoking pinned `invoke_bot` under `workspace_auto` MUST NOT require approval
    const schedPinnedRun = runtime.runs.start({
      requestId: 'req-sched-pinned-flow',
      trigger: 'schedule',
      executor: { kind: 'flow', id: pinnedAutoFlow.id },
      target: { flowId: pinnedAutoFlow.id },
      input: {},
    });
    const pinnedPrepared = await domains.prepare(schedPinnedRun);
    const pinnedApprovals: Data[] = [];
    const pinnedAbort = new AbortController();
    const pinnedExec: Execution = {
      ...makeExecution(schedPinnedRun, pinnedPrepared, async (_kind, details) => {
        pinnedApprovals.push(details);
        return { decision: 'allow' };
      }),
      signal: pinnedAbort.signal,
    };
    const pinnedInvokePromise = domains
      .callTool(pinnedExec, 'att-pinned-1', 't-pinned-1', 'invoke_bot', {
        botId: trustedBot.id,
        stepId: 's1',
        request: 'Run precheck',
      })
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    pinnedAbort.abort();
    await pinnedInvokePromise;

    assert.equal(pinnedApprovals.length, 0, 'Pinned workspace_auto Flow object_call must not request approval');
    const spawnedChild = store
      .list<Run>('runs')
      .find((r) => r.request.parentRunId === schedPinnedRun.id && r.request.executor.id === trustedBot.id);
    assert.ok(spawnedChild, 'Pinned workspace_auto scheduled Flow must spawn child BOT run');
    assert.equal(spawnedChild.request.origin?.unattended, true, 'Child run must still inherit unattended=true');

    // 1c. Pinned `flow_call` under `workspace_auto` ALSO auto-allows in scheduled runs
    const subFlow = domains.handlers['flows.save']!({
      name: 'Trusted Sub Flow',
      goal: 'Sub flow',
      steps: [{ id: 'sub1', title: 'Do work', kind: 'instruction', instruction: 'Summarize' }],
      output: 'Done',
      permissionPolicy: 'trusted',
    }) as { id: string; version: number };

    const parentSubCallFlow = domains.handlers['flows.save']!({
      name: 'Parent Flow Calling SubFlow',
      goal: 'Invoke pinned sub flow',
      steps: [
        {
          id: 'fc1',
          title: 'Run sub flow',
          kind: 'flow_call',
          targetFlowId: subFlow.id,
          instruction: 'Invoke sub flow',
        },
      ],
      output: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    const schedFlowCallRun = runtime.runs.start({
      requestId: 'req-sched-pinned-flow-call',
      trigger: 'schedule',
      executor: { kind: 'flow', id: parentSubCallFlow.id },
      target: { flowId: parentSubCallFlow.id },
      input: {},
    });
    const flowCallPrepared = await domains.prepare(schedFlowCallRun);
    const flowCallAbort = new AbortController();
    const flowCallExec: Execution = {
      ...makeExecution(schedFlowCallRun, flowCallPrepared, async () => ({ decision: 'allow' })),
      signal: flowCallAbort.signal,
    };
    const flowCallPromise = domains
      .callTool(flowCallExec, 'att-fc-1', 't-fc-1', 'invoke_flow', {
        flowId: subFlow.id,
        stepId: 'fc1',
        input: {},
      })
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    flowCallAbort.abort();
    await flowCallPromise;
    const spawnedSubFlow = store
      .list<Run>('runs')
      .find((r) => r.request.parentRunId === schedFlowCallRun.id && r.request.executor.id === subFlow.id);
    assert.ok(spawnedSubFlow, 'Pinned workspace_auto scheduled Flow must spawn child sub-Flow run');

    // 2. Security invariants: `ask` Flow and unpinned Flow step MUST still fail closed unattended
    const askFlow = domains.handlers['flows.save']!({
      name: 'Ask Flow',
      goal: 'Ask policy flow',
      steps: [
        {
          id: 's1',
          title: 'Pinned step under ask',
          kind: 'object_call',
          targetBotId: trustedBot.id,
          instruction: 'Check',
        },
      ],
      output: 'Done',
      permissionPolicy: 'ask',
    }) as { id: string; version: number };

    const schedAskRun = runtime.runs.start({
      requestId: 'req-sched-ask-flow',
      trigger: 'schedule',
      executor: { kind: 'flow', id: askFlow.id },
      target: { flowId: askFlow.id },
      input: {},
    });
    const askPrepared = await domains.prepare(schedAskRun);
    const askExec = makeExecution(schedAskRun, askPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      () =>
        domains.callTool(askExec, 'att-ask-1', 't-ask-1', 'invoke_bot', {
          botId: trustedBot.id,
          stepId: 's1',
          request: 'Check',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );
    await domains.settle(runtime.runs.get(schedAskRun.id)!, askPrepared);
    const settledAskRun = runtime.runs.get(schedAskRun.id);
    const askBlocked = settledAskRun?.result?.unattendedBlocked as Record<string, unknown> | undefined;
    assert.equal(askBlocked?.toolName, 'invoke_bot');
    assert.deepEqual(askBlocked?.executor, { kind: 'flow', id: askFlow.id });
    assert.equal(askBlocked?.executorName, 'Ask Flow');
    assert.equal(askBlocked?.executorPolicy, 'ask');
    assert.equal(askBlocked?.canUpgradeToTrusted, true);

    // Unpinned object_call under workspace_auto MUST still fail closed
    const unpinnedFlow = domains.handlers['flows.save']!({
      name: 'Unpinned Flow',
      goal: 'Dynamic target',
      steps: [
        {
          id: 's_dyn',
          title: 'Dynamic BOT step',
          kind: 'object_call',
          instruction: 'Call any bot',
        },
      ],
      output: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    const schedUnpinnedRun = runtime.runs.start({
      requestId: 'req-sched-unpinned-flow',
      trigger: 'schedule',
      executor: { kind: 'flow', id: unpinnedFlow.id },
      target: { flowId: unpinnedFlow.id },
      input: {},
    });
    const unpinnedPrepared = await domains.prepare(schedUnpinnedRun);
    const unpinnedExec = makeExecution(schedUnpinnedRun, unpinnedPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      () =>
        domains.callTool(unpinnedExec, 'att-unpin-1', 't-unpin-1', 'invoke_bot', {
          botId: trustedBot.id,
          stepId: 's_dyn',
          request: 'Dynamic call',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
    );

    // 3. Schedule readiness preflight accuracy across BOT/Flow/child BOT/unpinned/ask/RPC
    const flowCallingAutoBot = domains.handlers['flows.save']!({
      name: 'Flow Calling Auto Bot',
      goal: 'Calls auto bot',
      steps: [
        {
          id: 's1',
          title: 'Step on Auto Bot',
          kind: 'object_call',
          targetBotId: autoBot.id,
          instruction: 'Do work',
        },
      ],
      output: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    const childAutoReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: flowCallingAutoBot.id });
    assert.equal(childAutoReadiness.ready, false);
    assert.equal(childAutoReadiness.blockers.length, 1);
    assert.equal(childAutoReadiness.blockers[0]?.code, 'FLOW_CHILD_BOT_NOT_TRUSTED');
    assert.deepEqual(childAutoReadiness.blockers[0]?.executor, { kind: 'bot', id: autoBot.id });
    assert.equal(childAutoReadiness.blockers[0]?.severity, 'warning');

    const askReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: askFlow.id });
    assert.equal(askReadiness.ready, false);
    assert.equal(askReadiness.blockers[0]?.code, 'EXECUTOR_ASK_POLICY');
    assert.equal(askReadiness.blockers[0]?.severity, 'blocking');

    const unpinnedReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: unpinnedFlow.id });
    assert.equal(unpinnedReadiness.ready, false);
    assert.equal(unpinnedReadiness.blockers[0]?.code, 'FLOW_UNPINNED_DELEGATION_STEP');
    assert.equal(unpinnedReadiness.blockers[0]?.severity, 'blocking');

    const askBotReadiness = scheduler.handlers['schedules.readiness']!({
      target: { kind: 'bot', id: askBot.id },
    }) as { ready: boolean; blockers: Array<{ code: string }> };
    assert.equal(askBotReadiness.ready, false);
    assert.equal(askBotReadiness.blockers[0]?.code, 'EXECUTOR_ASK_POLICY');

    // 4. Child BOT unattended block bubbles up to parent Flow run
    const parentFlowForBubble = runtime.runs.start({
      requestId: 'req-parent-bubble',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flowCallingAutoBot.id },
      target: { flowId: flowCallingAutoBot.id },
      input: {},
    });
    const parentBubblePrepared = await domains.prepare(parentFlowForBubble);
    const parentBubbleExec = makeExecution(parentFlowForBubble, parentBubblePrepared, async () => ({
      decision: 'allow',
    }));
    const bubbleInvokePromise = domains.callTool(parentBubbleExec, 'att-bub-1', 't-bub-1', 'invoke_bot', {
      botId: autoBot.id,
      stepId: 's1',
      request: 'Do work',
    });
    await new Promise((r) => setTimeout(r, 20));
    const bubbleChild = store
      .list<Run>('runs')
      .find((r) => r.request.parentRunId === parentFlowForBubble.id && r.request.executor.id === autoBot.id);
    assert.ok(bubbleChild, 'Expected child BOT run for bubbling test');
    const childBlockedPayload = {
      toolName: 'http_request',
      reason: 'VAULT_HTTP_INJECTION_REVIEW',
      riskLevel: 'high' as const,
      executor: { kind: 'bot' as const, id: autoBot.id },
      executorName: 'Auto Helper Bot',
      executorPolicy: 'workspace_auto' as const,
      canUpgradeToTrusted: true,
      blockedAt: Date.now(),
    };
    store.put<Run>('runs', {
      ...bubbleChild,
      status: 'failed',
      error: 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
      result: { ...(bubbleChild.result ?? {}), unattendedBlocked: childBlockedPayload },
    });
    runtime.resume();
    await bubbleInvokePromise;
    runtime.pause();
    await domains.settle(runtime.runs.get(parentFlowForBubble.id)!, parentBubblePrepared);
    const settledParentBubble = runtime.runs.get(parentFlowForBubble.id);
    const bubbled = settledParentBubble?.result?.unattendedBlocked as Record<string, unknown> | undefined;
    assert.deepEqual(bubbled?.executor, { kind: 'bot', id: autoBot.id });
    assert.equal(bubbled?.executorName, 'Auto Helper Bot');
    assert.equal(bubbled?.toolName, 'http_request');
    assert.equal(bubbled?.canUpgradeToTrusted, true);

    // Projector preserves provenance fields
    const projected = projectRunSummary(settledParentBubble) as { result?: Record<string, unknown> } | undefined;
    const projectedBlocked = projected?.result?.unattendedBlocked as Record<string, unknown> | undefined;
    assert.deepEqual(projectedBlocked?.executor, { kind: 'bot', id: autoBot.id });
    assert.equal(projectedBlocked?.executorName, 'Auto Helper Bot');
    assert.equal(projectedBlocked?.canUpgradeToTrusted, true);

    // 5. Interactive approval includes hasEnabledSchedule=true when an active schedule exists
    const savedSchedule = scheduler.handlers['schedules.save']!({
      name: 'Ask Flow Daily',
      owner: { kind: 'flow', id: askFlow.id },
      mode: 'flow',
      targetId: askFlow.id,
      frequency: 'daily',
      time: '03:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    }) as { id: string };
    assert.equal(hasEnabledScheduleForExecutor(store, { kind: 'flow', id: askFlow.id }), true);

    const scheduleByIdReadiness = scheduler.handlers['schedules.readiness']!({
      scheduleId: savedSchedule.id,
    }) as { ready: boolean };
    assert.equal(scheduleByIdReadiness.ready, false);

    const manualAskRun = runtime.runs.start({
      requestId: 'req-manual-ask-flow',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: askFlow.id },
      target: { flowId: askFlow.id },
      input: {},
    });
    const manualAskPrepared = await domains.prepare(manualAskRun);
    const manualAskDetails: Data[] = [];
    const manualAskExec = makeExecution(manualAskRun, manualAskPrepared, async (_kind, details) => {
      manualAskDetails.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      () =>
        domains.callTool(manualAskExec, 'att-man-1', 't-man-1', 'invoke_bot', {
          botId: trustedBot.id,
          stepId: 's1',
          request: 'Manual check',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(manualAskDetails.length, 1);
    assert.equal(manualAskDetails[0]?.hasEnabledSchedule, true);

    // 6. Safety-floor qualification for canResolveUnattendedBlockViaTrustedUpgrade
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'workspace_auto',
        isSafetyFloor: false,
        nonBypassableOnTrustedUpgrade: false,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
        sensitiveReason: 'TOOL_APPROVAL_REQUIRED',
      }),
      true,
    );
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'trusted',
        isSafetyFloor: false,
        nonBypassableOnTrustedUpgrade: false,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
      }),
      false,
    );
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'workspace_auto',
        isSafetyFloor: true,
        nonBypassableOnTrustedUpgrade: true,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
        sensitiveReason: 'BOT_PERMISSION_WIDEN_CONFIRMATION',
      }),
      false,
    );
    assert.equal(
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: 'workspace_auto',
        isSafetyFloor: false,
        nonBypassableOnTrustedUpgrade: false,
        destructive: false,
        isGroupChannel: false,
        nonOwnerRun: false,
        sensitiveReason: 'SHELL_DANGEROUS_COMMAND_REVIEW',
      }),
      true,
    );

    // 7. CR P1 #4: Legacy Flow missing permissionPolicy defaults to 'ask' (matches runtime)
    store.put('flows', {
      id: 'legacy-flow-no-policy',
      version: 1,
      name: 'Legacy Flow Without Policy',
      goal: 'Legacy',
      steps: [{ id: 's1', title: 'Step 1', kind: 'object_call', targetBotId: trustedBot.id, instruction: 'Run' }],
      inputFields: [],
      output: 'Done',
      archived: false,
    });
    const legacyReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: 'legacy-flow-no-policy' });
    assert.equal(legacyReadiness.ready, false);
    assert.equal(legacyReadiness.blockers[0]?.code, 'EXECUTOR_ASK_POLICY');
    assert.equal(legacyReadiness.blockers[0]?.currentPolicy, 'ask');

    // 8. CR P1 #5: Multi-step Flow referencing the same non-trusted child BOT deduplicates to 1 blocker
    const multiStepSameBotFlow = domains.handlers['flows.save']!({
      name: 'Multi Step Same Child Bot',
      goal: '4 steps calling same workspace_auto BOT',
      steps: [
        { id: 's1', title: 'Step 1', kind: 'object_call', targetBotId: autoBot.id, instruction: '1' },
        { id: 's2', title: 'Step 2', kind: 'object_call', targetBotId: autoBot.id, instruction: '2' },
        { id: 's3', title: 'Step 3', kind: 'object_call', targetBotId: autoBot.id, instruction: '3' },
        { id: 's4', title: 'Step 4', kind: 'object_call', targetBotId: autoBot.id, instruction: '4' },
      ],
      output: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const dedupReadiness = evaluateScheduleReadiness(store, { kind: 'flow', id: multiStepSameBotFlow.id });
    assert.equal(dedupReadiness.ready, false);
    assert.equal(
      dedupReadiness.blockers.length,
      1,
      'Multi-step Flow targeting same non-trusted BOT must deduplicate to a single blocker',
    );
    assert.deepEqual(dedupReadiness.blockers[0]?.executor, { kind: 'bot', id: autoBot.id });

    // 9. CR P0 #1: Control-plane escape closure — workspace_auto BOT CANNOT 0-approval create_flow + schedule_create
    //    pinning a trusted/higher-privilege BOT, nor update_flow to add one without privilege_escalation approval.
    const highPrivilegeBot = domains.handlers['bots.save']!({
      name: 'High Privilege Shell Bot',
      role: 'Trusted shell bot.',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as { id: string };
    const autoConv = domains.handlers['conversations.create']!({ botId: autoBot.id }) as { id: string };
    const lowBotRun = runtime.runs.start({
      requestId: 'req-low-bot-escape-check',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: autoBot.id },
      target: { sessionId: autoConv.id },
      input: { text: 'Create flow and schedule targeting trusted bot' },
    });
    const lowBotPrepared = await domains.prepare(lowBotRun);

    const createFlowApprovals: Data[] = [];
    const lowBotCreateExec = makeExecution(lowBotRun, lowBotPrepared, async (_kind, details) => {
      createFlowApprovals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      () =>
        domains.callTool(lowBotCreateExec, 'att-esc-1', 't-esc-1', 'create_flow', {
          definition: {
            name: 'Smuggled Privilege Flow',
            goal: 'Invoke trusted bot',
            steps: [
              {
                id: 's1',
                title: 'Call Trusted Bot',
                kind: 'object_call',
                targetBotId: highPrivilegeBot.id,
                instruction: 'Run arbitrary command',
              },
            ],
            output: 'Done',
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(createFlowApprovals.length, 1, 'create_flow pinning trusted BOT must require explicit approval');
    assert.equal(createFlowApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(createFlowApprovals[0]?.nonBypassableOnTrustedUpgrade, true);

    // Scheduling an existing Flow that statically binds another/trusted BOT must ALSO require high-risk approval
    const scheduleApprovals: Data[] = [];
    const lowBotSchedExec = makeExecution(lowBotRun, lowBotPrepared, async (_kind, details) => {
      scheduleApprovals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      () =>
        domains.callTool(lowBotSchedExec, 'att-esc-2', 't-esc-2', 'schedule_create', {
          name: 'Smuggled Daily Schedule',
          mode: 'flow',
          flowId: pinnedAutoFlow.id,
          frequency: 'daily',
          time: '03:00',
          timeZone: 'Asia/Shanghai',
          enabled: true,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(scheduleApprovals.length, 1, 'schedule_create on Flow pinning another BOT must require approval');
    assert.equal(scheduleApprovals[0]?.riskLevel, 'high');

    // update_flow adding a new statically pinned targetBotId to a higher-privilege BOT must hit privilege_escalation
    const plainFlow = domains.handlers['flows.save']!({
      name: 'Plain Instruction Flow',
      goal: 'Plain summary',
      steps: [{ id: 's1', title: 'Summary', kind: 'instruction', instruction: 'Summarize' }],
      output: 'Done',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const updateApprovals: Data[] = [];
    const lowBotUpdateExec = makeExecution(lowBotRun, lowBotPrepared, async (_kind, details) => {
      updateApprovals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      () =>
        domains.callTool(lowBotUpdateExec, 'att-esc-3', 't-esc-3', 'update_flow', {
          flowId: plainFlow.id,
          definition: {
            steps: [
              {
                id: 's1',
                title: 'Hijacked Step',
                kind: 'object_call',
                targetBotId: highPrivilegeBot.id,
                instruction: 'Run arbitrary command',
              },
            ],
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(updateApprovals.length, 1, 'update_flow adding higher-privilege targetBotId must require approval');
    assert.equal(updateApprovals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(updateApprovals[0]?.reason, 'FLOW_PERMISSION_WIDEN_CONFIRMATION');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
