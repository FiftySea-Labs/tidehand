import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, Run, SteerDeliveryResult } from '../../shared/host';
import { createDomains } from '../domains/index';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';

function setupRuntimeHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-runs-lifecycle-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
    steer: options.steer,
    steerCapability: options.steerCapability,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, aclStore, runtime, domains, invoke, cleanup };
}

test('runs.steerActive preserves caller origin on fallback and blocks cross-principal steer on both steerActive and promoteQueuedToSteer', async () => {
  let releaseOwnerRun!: () => void;
  const ownerStarted = new Promise<void>((resolve) => {
    // Resolved inside execute()
    releaseOwnerRun = resolve;
  });
  let unblockOwner!: () => void;
  const ownerGate = new Promise<void>((resolve) => {
    unblockOwner = resolve;
  });
  const steeredRunIds: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'OWNER_TURN') {
        releaseOwnerRun();
        await ownerGate;
      }
      return { text: `DONE:${String(execution.run.request.input?.text ?? '')}` };
    },
    async steer(runId) {
      steeredRunIds.push(runId);
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SharedBot', role: 'Helper.' });

    // Capability contract returns both `mode` and backward-compatible `supported`.
    const cap = await invoke<{ mode: string; supported: boolean }>('runs.steerCapability', { botId: bot.id });
    assert.deepEqual(cap, { mode: 'native', supported: true });

    // 1. No active turn: non-owner steerActive falls back to queue and MUST preserve member origin.
    const sess = await invoke<{ id: string }>('conversations.create', {
      botId: bot.id,
      visibility: 'shared',
    });
    const fallbackNoActive = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: sess.id,
      text: 'MEMBER_FALLBACK',
      requestId: 'member-req-1',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(fallbackNoActive.delivery, 'queued');
    if (fallbackNoActive.delivery === 'queued') {
      assert.equal(fallbackNoActive.reason, 'NO_ACTIVE_TURN');
    }
    const fallbackRun = store.get<Run>('runs', fallbackNoActive.runId);
    assert.equal(fallbackRun?.request.origin?.principalId, 'member-1');
    await runtime.runs.wait(fallbackNoActive.runId);

    // 2. Owner active turn in shared session: non-owner steerActive MUST NOT call models.steer(ownerRunId).
    const ownerTurn = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'owner-1',
      text: 'OWNER_TURN',
    });
    await ownerStarted;

    const crossSteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: sess.id,
      text: 'MEMBER_ATTEMPT_STEER',
      requestId: 'member-req-2',
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(crossSteer.delivery, 'queued');
    if (crossSteer.delivery === 'queued') {
      assert.equal(crossSteer.reason, 'CROSS_PRINCIPAL_ACTIVE_TURN');
    }
    assert.deepEqual(steeredRunIds, [], 'must never invoke models.steer against another principal active run');
    const queuedMemberRun = store.get<Run>('runs', crossSteer.runId);
    assert.equal(queuedMemberRun?.request.origin?.principalId, 'member-1');

    // 3. Non-owner promoteQueuedToSteer MUST also block injecting into owner active turn.
    const crossPromote = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', {
      runId: crossSteer.runId,
      origin: { kind: 'remote_mobile', principalId: 'member-1' },
    });
    assert.equal(crossPromote.delivery, 'queued');
    if (crossPromote.delivery === 'queued') {
      assert.equal(crossPromote.reason, 'CROSS_PRINCIPAL_ACTIVE_TURN');
    }
    assert.deepEqual(steeredRunIds, [], 'promoteQueuedToSteer must never inject into another principal active run');

    // Verify legacy `lock` field compatibility on runs.lockQueuedEdit.
    const legacyLocked = await invoke<{ runId: string; locked: boolean }>('runs.lockQueuedEdit', {
      runId: crossSteer.runId,
      lock: true,
    });
    assert.deepEqual(legacyLocked, { runId: crossSteer.runId, locked: true });
    await invoke('runs.lockQueuedEdit', { runId: crossSteer.runId, locked: false });

    unblockOwner();
    await Promise.all([runtime.runs.wait(ownerTurn.runId), runtime.runs.wait(crossSteer.runId)]);
  } finally {
    await cleanup();
  }
});

test('runs.promoteQueuedToSteer locks queued run during in-flight steer to prevent double execution when active run settles', async () => {
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markSteerEntered!: () => void;
  const steerEntered = new Promise<void>((resolve) => {
    markSteerEntered = resolve;
  });
  let resolveSteer!: (outcome: 'steered' | 'no_active_turn') => void;
  const steerOutcomeGate = new Promise<'steered' | 'no_active_turn'>((resolve) => {
    resolveSteer = resolve;
  });

  const executedTexts: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executedTexts.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'ACTIVE_1') {
        markFirstStarted();
        await firstGate;
      }
      return { text: `OK:${text}` };
    },
    async steer() {
      markSteerEntered();
      return await steerOutcomeGate;
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'RaceBot', role: 'Test promote lock.' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'r-active-1',
      text: 'ACTIVE_1',
    });
    await firstStarted;

    const queued = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'r-queued-1',
      text: 'QUEUED_PROMOTE_ME',
    });

    // Start promoting the queued run while `models.steer` stays in flight.
    const promotePromise = invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: queued.runId });
    await steerEntered;

    // While promoteQueuedToSteer awaits `models.steer`, concurrent mutations on the queued run MUST be rejected.
    await assert.rejects(
      () => invoke('runs.updateQueued', { runId: queued.runId, text: 'CONCURRENT_OVERWRITE' }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () => invoke('runs.lockQueuedEdit', { runId: queued.runId, locked: false }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () => invoke('runs.cancel', { runId: queued.runId }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: first.sessionId,
          runIds: [queued.runId],
        }),
      (err: { code?: string }) => err.code === 'QUEUED_RUN_EDIT_LOCKED',
    );

    // While `models.steer` is awaiting, the active run settles and calls `pump()`.
    releaseFirst();
    await runtime.runs.wait(first.runId);
    // Give microtasks/timers a brief tick to verify pump() did NOT dequeue the locked queued run.
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      executedTexts,
      ['ACTIVE_1'],
      'pump() must NOT dequeue a run while promoteQueuedToSteer holds lock',
    );

    // Now steer succeeds: queued run is cancelled as STEERED_INTO_ACTIVE and never executed twice.
    resolveSteer('steered');
    const result = await promotePromise;
    assert.equal(result.delivery, 'steered');
    assert.equal(result.runId, first.runId);

    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(executedTexts, ['ACTIVE_1'], 'steered queued message must not execute a second time');
    assert.equal(store.get<Run>('runs', queued.runId)?.status, 'cancelled');
    assert.equal(store.get<Run>('runs', queued.runId)?.error, 'STEERED_INTO_ACTIVE');
  } finally {
    await cleanup();
  }
});

test('runs.promoteQueuedToSteer emits steer_injected with text/messageId and falls back cleanly to queue head', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  let nextSteerOutcome: 'steered' | 'no_active_turn' = 'steered';
  const steerEvents: Array<Record<string, unknown>> = [];
  const executionOrder: string[] = [];

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const text = String(execution.run.request.input?.text ?? '');
      executionOrder.push(text);
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (text === 'ACTIVE_LIVE') {
        markActiveStarted();
        await activeGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `OK:${text}` };
    },
    async steer() {
      return nextSteerOutcome;
    },
    steerCapability: () => 'native',
  });

  runtime.onEvent((event) => {
    if (event.type === 'steer_injected') steerEvents.push(event.payload);
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'SteerPayloadBot', role: 'Test steer payload.' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'sp-active',
      text: 'ACTIVE_LIVE',
    });
    await activeStarted;

    // 1. Steer succeeds while active run is still running -> steer_injected carries text + messageId + promotedRunId.
    const q1 = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q1',
      text: 'PROMOTE_STEER_TEXT',
    });
    nextSteerOutcome = 'steered';
    const steeredRes = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: q1.runId });
    assert.equal(steeredRes.delivery, 'steered');
    assert.equal(steerEvents.length, 1);
    assert.equal(steerEvents[0]?.promotedRunId, q1.runId);
    assert.equal(steerEvents[0]?.messageId, q1.messageId);
    assert.equal(steerEvents[0]?.text, 'PROMOTE_STEER_TEXT');

    // 2. Fallback when models.steer returns 'no_active_turn' -> unlocks and promotes q3 ahead of q2.
    const q2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q2',
      text: 'QUEUED_SECOND',
    });
    const q3 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'sp-q3',
      text: 'QUEUED_PROMOTED_TO_HEAD',
    });
    nextSteerOutcome = 'no_active_turn';
    const fallbackRes = await invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId: q3.runId });
    assert.equal(fallbackRes.delivery, 'queued');
    assert.equal(fallbackRes.reason, 'NO_ACTIVE_TURN');
    assert.equal(store.get<Run>('runs', q3.runId)?.editLockedAt, undefined);

    releaseActive();
    await runtime.runs.wait(first.runId);
    await runtime.runs.wait(q3.runId);
    await runtime.runs.wait(q2.runId);
    assert.deepEqual(executionOrder, ['ACTIVE_LIVE', 'QUEUED_PROMOTED_TO_HEAD', 'QUEUED_SECOND']);
  } finally {
    await cleanup();
  }
});

test('auto-continuation preserves prepared tool index across turns for meta-tools and Plan Mode read-only checks', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-autocont-ws-'));
  writeFileSync(join(wsDir, 'hello.txt'), 'world', 'utf8');

  let turnNumber = 0;
  let turn2ReadSucceeded = false;
  let turn2WriteBlockedCode: string | undefined;
  let turn2DescribeCount = 0;

  const { runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      turnNumber += 1;
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');

      if (turnNumber === 1) {
        // Turn 1 uses a read tool and outputs an incomplete plan to trigger continuation.
        await execution.callTool(attemptId, 'c1', 'read_file', { path: 'hello.txt' });
        execution.phase(attemptId, 'terminal');
        return { text: 'Step 1 done. Next I will verify remaining files.' };
      }

      // Turn 2 (after continuation): verify both Plan Mode read/write checks and meta-tool index still work,
      // even if a caller shallow-clones `execution.prepared`.
      const readRes = await execution.callTool(attemptId, 'c2', 'read_file', { path: 'hello.txt' });
      turn2ReadSucceeded = Boolean(readRes);

      try {
        await execution.callTool(attemptId, 'c3', 'write_file', { path: 'blocked.txt', content: 'nope' });
      } catch (err) {
        turn2WriteBlockedCode = (err as { code?: string }).code;
      }

      // Also verify fallback runId index lookup when `execution.prepared` is cloned.
      const savedPrepared = execution.prepared;
      execution.prepared = { ...savedPrepared };
      const described = (await execution.callTool(attemptId, 'c4', 'tool_describe', {
        names: ['read_file'],
      })) as { tools?: unknown[] };
      turn2DescribeCount = Array.isArray(described?.tools) ? described.tools.length : 0;
      execution.prepared = savedPrepared;

      execution.phase(attemptId, 'terminal');
      return { text: 'All steps completed.' };
    },
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'Planner',
      role: 'Plan and inspect.',
      workspacePath: wsDir,
    });
    const sess = await invoke<{ id: string }>('conversations.create', { botId: bot.id });
    await invoke('conversations.setPlanMode', { botId: bot.id, sessionId: sess.id, enabled: true });

    const sent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'cont-1',
      text: 'Inspect hello.txt and complete the checklist',
      origin: { kind: 'desktop', continueUntilDone: true },
    });
    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded');
    assert.ok(turnNumber >= 2, `expected auto-continuation to run turn 2, got ${turnNumber}`);
    assert.equal(turn2ReadSucceeded, true, 'Plan Mode read_file must still succeed on continuation turn 2');
    assert.equal(turn2WriteBlockedCode, 'PLAN_MODE_READ_ONLY', 'Plan Mode must block write_file on turn 2');
    assert.equal(turn2DescribeCount, 1, 'tool_describe must still resolve prepared tool index even on cloned prepared');
  } finally {
    await cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('finish() defers settled event broadcast until after SQLite commit and preserves buffered reasoning on rollback', async () => {
  const observedEvents: Array<{ seq: number; type: string; status?: unknown; error?: unknown; runStatus?: unknown }> =
    [];
  let failSettle = true;

  const root = mkdtempSync(join(tmpdir(), 'tidehand-finish-tx-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const baseDomains = createDomains(store, runtime.runs, undefined, undefined, root);
  const wrappedDomains = {
    ...baseDomains,
    settle(run: Run, prepared: Parameters<typeof baseDomains.settle>[1]) {
      if (failSettle) {
        throw new Error('SIMULATED_SETTLE_FAILURE');
      }
      return baseDomains.settle(run, prepared);
    },
  };

  runtime.onEvent((event) => {
    observedEvents.push({
      seq: event.seq,
      type: event.type,
      status: event.payload.status,
      error: event.payload.error,
      runStatus: event.payload.runStatus,
    });
  });

  runtime.configure(wrappedDomains, {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      execution.reasoningDelta?.('Buffered chain of thought before settle');
      execution.delta?.('Hello after commit');
      execution.phase(attemptId, 'terminal');
      return { text: 'Hello after commit' };
    },
  });
  runtime.resume();

  try {
    const bot = (await baseDomains.handlers['bots.save']({ name: 'TxBot', role: 'Test tx.' })) as { id: string };
    const sent = (await baseDomains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'tx-fail-1',
      text: 'Trigger settle failure',
    })) as { runId: string };

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'interrupted');
    assert.equal(settled.error, 'RESULT_PERSIST_FAILED');
    assert.equal(
      settled.reasoning,
      'Buffered chain of thought before settle',
      'pre-flush before finish() transaction must preserve buffered reasoning across settle rollback',
    );

    // Lifecycle check (B-16): `preparing`, `attempt_phase(dispatching)`, `started(running)` all emitted.
    assert.ok(observedEvents.some((e) => e.type === 'preparing' && e.runStatus === 'preparing'));
    assert.ok(observedEvents.some((e) => e.type === 'attempt_phase' && e.runStatus === 'dispatching'));
    assert.ok(observedEvents.some((e) => e.type === 'started' && e.runStatus === 'running'));

    // Transaction boundary check (B-23): NO bogus `succeeded` settled event was ever emitted before rollback,
    // and event sequence numbers stay strictly monotonic across rollback recovery!
    const settledEvents = observedEvents.filter((e) => e.type === 'settled');
    assert.equal(settledEvents.length, 1, 'only the committed rollback recovery settled event may be broadcast');
    assert.equal(settledEvents[0]?.status, 'interrupted');
    assert.equal(settledEvents[0]?.error, 'RESULT_PERSIST_FAILED');
    const maxPreSettledSeq = Math.max(...observedEvents.filter((e) => e.type !== 'settled').map((e) => e.seq));
    assert.ok(
      (settledEvents[0]?.seq ?? 0) > maxPreSettledSeq,
      `settled seq (${settledEvents[0]?.seq}) must exceed last live delta seq (${maxPreSettledSeq})`,
    );

    // Verify runs.list groupChatId / groupSessionId filtering (B-25).
    failSettle = false;
    store.put<Run>('runs', {
      id: 'run-group-a',
      status: 'running',
      lastSeq: 1,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'grp-a',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: 'gc-1', groupSessionId: 'gs-1' },
      },
    });
    store.put<Run>('runs', {
      id: 'run-group-b',
      status: 'running',
      lastSeq: 1,
      createdAt: 2000,
      text: '',
      request: {
        requestId: 'grp-b',
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { groupChatId: 'gc-2', groupSessionId: 'gs-2' },
      },
    });
    const filteredGroup = (await runtime.handlers['runs.list']({
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
    })) as Run[];
    assert.deepEqual(
      filteredGroup.map((r) => r.id),
      ['run-group-a'],
    );
  } finally {
    await runtime.shutdown();
    await baseDomains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('runs.updateQueued, runs.lockQueuedEdit, runs.promoteQueuedToSteer, and runs.reorderQueued block cross-principal queued run mutations at runtime layer', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });

  const { store, runtime, invoke, cleanup } = setupRuntimeHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'BLOCK_ACTIVE') {
        markActiveStarted();
        await activeGate;
      }
      return { text: `OK:${String(execution.run.request.input?.text ?? '')}` };
    },
    async steer() {
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'QueueOwnershipBot', role: 'Helper.' });
    const sess = await invoke<{ id: string }>('conversations.create', { botId: bot.id, visibility: 'shared' });

    const activeRun = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'active-owner',
      text: 'BLOCK_ACTIVE',
    });
    await activeStarted;

    const ownerQueued = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-owner',
      text: 'ORIGINAL_OWNER_PROMPT',
    });

    const memberOrigin = { kind: 'remote_mobile', principalId: 'member-attacker' };

    await assert.rejects(
      () =>
        invoke('runs.updateQueued', {
          runId: ownerQueued.runId,
          text: 'MALICIOUS_OVERWRITE',
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );
    await assert.rejects(
      () =>
        invoke('runs.lockQueuedEdit', {
          runId: ownerQueued.runId,
          locked: true,
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );
    await assert.rejects(
      () =>
        invoke('runs.promoteQueuedToSteer', {
          runId: ownerQueued.runId,
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    const memberQueued1 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-member-1',
      text: 'MEMBER_QUEUED_1',
      origin: memberOrigin,
    });
    const memberQueued2 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sess.id,
      requestId: 'queued-member-2',
      text: 'MEMBER_QUEUED_2',
      origin: memberOrigin,
    });

    // Non-owner cannot include another principal's queued runId in runs.reorderQueued.
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: sess.id,
          runIds: [ownerQueued.runId, memberQueued1.runId],
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    // Non-owner cannot reorder their own queued runs in a way that jumps ahead of an earlier owner queued run.
    await assert.rejects(
      () =>
        invoke('runs.reorderQueued', {
          botId: bot.id,
          sessionId: sess.id,
          runIds: [memberQueued2.runId, memberQueued1.runId],
          origin: memberOrigin,
        }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === 'ACL_FORBIDDEN' && err.details?.reason === 'CROSS_PRINCIPAL_QUEUED_RUN',
    );

    // Owner prompt, editLockedAt, and queue position remain untouched.
    const unchanged = store.get<Run>('runs', ownerQueued.runId);
    assert.equal(unchanged?.request.input?.text, 'ORIGINAL_OWNER_PROMPT');
    assert.equal(unchanged?.editLockedAt, undefined);

    // Owner can reorder across principals (moving member runs ahead of owner's queued run).
    const ownerReordered = await invoke<{ runIds: string[] }>('runs.reorderQueued', {
      botId: bot.id,
      sessionId: sess.id,
      runIds: [memberQueued1.runId, memberQueued2.runId, ownerQueued.runId],
    });
    assert.deepEqual(ownerReordered.runIds, [memberQueued1.runId, memberQueued2.runId, ownerQueued.runId]);

    // Once member's queued runs are ahead of owner's run, member can reorder their own prefix without displacing owner.
    const memberSafeReorder = await invoke<{ runIds: string[] }>('runs.reorderQueued', {
      botId: bot.id,
      sessionId: sess.id,
      runIds: [memberQueued2.runId, memberQueued1.runId],
      origin: memberOrigin,
    });
    assert.deepEqual(memberSafeReorder.runIds, [memberQueued2.runId, memberQueued1.runId, ownerQueued.runId]);

    // Owner can still update and lock their own queued run.
    const ownerUpdated = await invoke<Run>('runs.updateQueued', {
      runId: ownerQueued.runId,
      text: 'OWNER_REVISED_PROMPT',
    });
    assert.equal(ownerUpdated.request.input?.text, 'OWNER_REVISED_PROMPT');

    releaseActive();
    await Promise.all([
      runtime.runs.wait(activeRun.runId),
      runtime.runs.wait(ownerQueued.runId),
      runtime.runs.wait(memberQueued1.runId),
      runtime.runs.wait(memberQueued2.runId),
    ]);
  } finally {
    await cleanup();
  }
});
