import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run } from '../../shared/host';
import { isBrowserHandoffUnavailable } from '../policy/run-origin';
import { detectPinnedStepPrivilegeDrift, evaluateScheduleReadiness } from '../policy/schedule-readiness';
import { resolveExecutorWorkspace } from '../policy/workspace-scope';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function makeExecution(
  run: Run,
  prepared: Execution['prepared'],
  askHandler: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared,
    signal: controller.signal,
    attempt: () => 'att-track-c',
    phase: () => {},
    delta: () => {},
    ask: askHandler,
    callTool: async () => ({}),
  };
}

test('P1-4: pinned Flow steps record approvedTargetPolicyRank, detect post-pin privilege drift, and honor capChildPolicyToFlow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-track-c-drift-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });

  try {
    const workerBot = domains.handlers['bots.save']!({
      name: 'Worker Bot',
      role: 'Handles routine sync',
      permissionPolicy: 'workspace_auto',
    }) as Item & { version: number };

    const flow = domains.handlers['flows.save']!({
      name: 'Orchestrator Flow',
      goal: 'Delegate to worker bot',
      steps: [
        {
          id: 's1',
          title: 'Delegate Step',
          kind: 'object_call',
          targetBotId: workerBot.id,
          instruction: 'Sync items',
        },
      ],
      output: 'Summary',
      permissionPolicy: 'workspace_auto',
    }) as Item & { version: number; steps: Array<{ id: string; approvedTargetPolicyRank?: number }> };

    // 1. Persisted step automatically captures approvedTargetPolicyRank=1 (workspace_auto).
    assert.equal(flow.steps[0]?.approvedTargetPolicyRank, 1);
    assert.equal(detectPinnedStepPrivilegeDrift(store, flow as Data, flow.steps[0]!).drifted, false);

    // 2. Post-pin upgrade of workerBot to `trusted` triggers privilege drift detection in readiness & runtime.
    domains.handlers['bots.save']!({
      id: workerBot.id,
      expectedVersion: workerBot.version,
      name: 'Worker Bot',
      role: 'Handles routine sync',
      permissionPolicy: 'trusted',
    });

    const drift = detectPinnedStepPrivilegeDrift(store, flow as Data, flow.steps[0]!);
    assert.equal(drift.drifted, true);
    assert.equal(drift.targetPolicy, 'trusted');

    const readiness = evaluateScheduleReadiness(store, { kind: 'flow', id: flow.id });
    assert.equal(readiness.ready, false);
    const driftBlocker = readiness.blockers.find((b) => b.code === 'FLOW_CHILD_PRIVILEGE_DRIFT');
    assert.ok(driftBlocker, 'schedule readiness must flag FLOW_CHILD_PRIVILEGE_DRIFT');
    assert.equal(driftBlocker?.canUpgradeToTrusted, false);

    // Runtime execution of the drifted step MUST prompt with FLOW_CHILD_PRIVILEGE_DRIFT (not auto-allow).
    const flowRun = runtime.runs.start({
      requestId: 'req-drift-flow',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
    });
    const prepared = await domains.prepare(flowRun);
    const approvals: Data[] = [];
    const exec = makeExecution(flowRun, prepared, async (_k, details) => {
      approvals.push(details);
      return { decision: 'deny' };
    });
    await assert.rejects(
      domains.callTool(exec, 'att-drift', 'call-drift-1', 'invoke_bot', {
        botId: workerBot.id,
        stepId: 's1',
        request: 'Run sync',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.reason, 'FLOW_CHILD_PRIVILEGE_DRIFT');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 3. Enabling capChildPolicyToFlow clears drift and clamps child run policy rank in resolveExecutorWorkspace.
    const cappedFlow = domains.handlers['flows.save']!({
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Orchestrator Flow',
      goal: 'Delegate to worker bot',
      steps: [
        {
          id: 's1',
          title: 'Delegate Step',
          kind: 'object_call',
          targetBotId: workerBot.id,
          instruction: 'Sync items',
          capChildPolicyToFlow: true,
        },
      ],
      output: 'Summary',
      permissionPolicy: 'workspace_auto',
    }) as Item & { version: number; steps: Array<{ id: string; capChildPolicyToFlow?: boolean }> };

    assert.equal(detectPinnedStepPrivilegeDrift(store, cappedFlow as Data, cappedFlow.steps[0]!).drifted, false);
    const cappedChildRun = runtime.runs.start({
      requestId: 'req-capped-child',
      trigger: 'object_call',
      executor: { kind: 'bot', id: workerBot.id },
      target: { sessionId: 'call-session-capped' },
      input: { text: 'Sync items' },
      parentRunId: flowRun.id,
      origin: { kind: 'desktop', isOwner: true, maxPermissionPolicyRank: 1 },
    });
    const cappedWs = resolveExecutorWorkspace(store, cappedChildRun, undefined, dataDir);
    assert.equal(
      cappedWs.policy,
      'workspace_auto',
      'trusted child BOT must clamp to workspace_auto when maxPermissionPolicyRank=1',
    );
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4: isBrowserHandoffUnavailable aligns manual Flow and child BOT while blocking unattended, non-owner, and group runs', () => {
  const baseRun = (overrides: Partial<Run['request']>): Run => ({
    id: 'run-1',
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-1' },
      target: { flowId: 'flow-1' },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
      ...overrides,
    },
  });

  const ownerCtx = { nonOwnerRun: false, isGroupChannel: false, isNativeGroupChat: false };

  // Manual Flow and interactive child BOT both allow interactive browser_handoff.
  assert.equal(isBrowserHandoffUnavailable(baseRun({ trigger: 'flow_manual' }), ownerCtx), false);
  assert.equal(
    isBrowserHandoffUnavailable(baseRun({ trigger: 'object_call', executor: { kind: 'bot', id: 'bot-1' } }), ownerCtx),
    false,
  );

  // Scheduled Flow, unattended child BOT, webhook, non-owner, and group runs all disable browser_handoff.
  assert.equal(isBrowserHandoffUnavailable(baseRun({ trigger: 'schedule' }), ownerCtx), true);
  assert.equal(
    isBrowserHandoffUnavailable(
      baseRun({ trigger: 'object_call', origin: { kind: 'desktop', isOwner: true, unattended: true } }),
      ownerCtx,
    ),
    true,
  );
  assert.equal(isBrowserHandoffUnavailable(baseRun({ origin: { kind: 'webhook', unattended: true } }), ownerCtx), true);
  assert.equal(isBrowserHandoffUnavailable(baseRun({}), { ...ownerCtx, nonOwnerRun: true }), true);
  assert.equal(isBrowserHandoffUnavailable(baseRun({}), { ...ownerCtx, isGroupChannel: true }), true);
  assert.equal(isBrowserHandoffUnavailable(baseRun({}), { ...ownerCtx, isNativeGroupChat: true }), true);
});
